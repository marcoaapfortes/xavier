import type { Stmt } from "./driver.js";
import { suggestionsAbout } from "./suggestions.js";
import type { StoreContext } from "./entries.js";
import {
  cascade,
  compact,
  dropQuotes,
  erase,
  eventsOnlyAbout,
  FORGOTTEN,
  forgottenHash,
  journalAboutEvents,
  messagesToRedact,
  notesOnlyAbout,
  type Part,
} from "./forget-redact.js";
import { NotFoundError } from "../core/errors.js";
import type { ErasureReceipt, RequestedVia } from "../core/types.js";
import { hmacHex, jsonList, parseJsonArray } from "../core/util.js";

export { FORGOTTEN, forgottenFlags } from "./forget-redact.js";

export interface ForgetResult {
  receipt: ErasureReceipt;
  /** Entry ids that were deleted. */
  entryIds: string[];
}

export interface ForgetHooks {
  /** Runs after the batch commits, before compaction; for app-side copies (§6.3). */
  afterForget?: (receipt: ErasureReceipt, entryIds: string[]) => Promise<void> | void;
}

/**
 * "Forget that" (§6.2): hard-deletes one fact, the older versions of it in its
 * supersession chain, every inference built on any of them (recursively), their
 * history, signals, vectors and watch state, and redacts the messages they came from
 * and the replies to those messages, remembering only a keyed hash of each.
 * A newer entry that replaced the fact is a different fact and stays, but the message
 * it came from is redacted: it usually names the old fact while replacing it.
 */
export async function forgetEntry(
  ctx: StoreContext,
  entryId: string,
  secret: string,
  opts: { requestedVia?: RequestedVia } & ForgetHooks = {},
): Promise<ForgetResult> {
  const { rows } = await ctx.db.execute("SELECT id FROM entries WHERE ns = ? AND id = ?", [ctx.ns, entryId]);
  if (!rows[0]) throw new NotFoundError(`entry ${entryId}`);

  const ids = await cascade(ctx, [entryId], true);
  const ids_ = jsonList(ids);
  const { rows: origins } = await ctx.db.execute(
    `SELECT origin_msg_ids FROM entries WHERE ns = ? AND (id IN (SELECT value FROM json_each(?))
       OR id IN (SELECT superseded_by FROM entries WHERE ns = ? AND id IN (SELECT value FROM json_each(?))))`,
    [ctx.ns, ids_, ctx.ns, ids_],
  );
  const { rows: woke } = await ctx.db.execute(
    `SELECT message_id FROM notifications WHERE ns = ? AND message_id IS NOT NULL AND (entry_id IN (SELECT value FROM json_each(?))
       OR id IN (SELECT digest_id FROM notifications WHERE ns = ? AND entry_id IN (SELECT value FROM json_each(?))))`,
    [ctx.ns, ids_, ctx.ns, ids_],
  );
  const originIds = [
    ...new Set([...origins.flatMap((r) => parseJsonArray(r.origin_msg_ids)), ...woke.map((r) => String(r.message_id))]),
  ];
  const redacted = await messagesToRedact(ctx, originIds);
  const msgIds = jsonList(redacted.map((m) => m.id));
  const sourceIds = jsonList([...new Set([...originIds, ...redacted.map((m) => m.id)])]);
  const { rows: factRows } = await ctx.db.execute(
    `SELECT subject, content, evidence_event_id FROM entries WHERE ns = ? AND id IN (SELECT value FROM json_each(?))`,
    [ctx.ns, ids_],
  );
  const subjects = factRows.map((r) => r.subject).filter((s): s is string => typeof s === "string" && s.length > 0);
  const evidence = [...factRows.map((r) => String(r.content)), ...redacted.map((m) => m.content)];
  const matchedEvents = [
    ...new Set([
      ...(await eventsOnlyAbout(ctx, subjects, evidence)),
      ...factRows.map((r) => r.evidence_event_id).filter((id): id is string => typeof id === "string" && id.length > 0),
    ]),
  ];
  const matchedJournal = [
    ...(await notesOnlyAbout(ctx, subjects, evidence)),
    ...(await journalAboutEvents(ctx, matchedEvents)),
    ...(await suggestionsAbout(ctx, ids, subjects, evidence)),
  ];
  const journalIds = jsonList(matchedJournal);
  const quotes = await dropQuotes(ctx, redacted);
  const createdAt = ctx.now().toISOString();
  const remembered: Stmt[] = await Promise.all(
    redacted.map(async (m) => ({
      sql: "INSERT INTO forgotten_messages (ns, subject, hash, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      params: [ctx.ns, m.user, await forgottenHash(secret, ctx.ns, m.user, m.content), createdAt],
    })),
  );

  const entryIn = "(SELECT value FROM json_each(?))";
  const signalIn = `(SELECT id FROM signals WHERE ns = ? AND source_entry_id IN ${entryIn})`;
  const parts: Part[] = [
    {
      label: "history",
      table: "history",
      where: `ns = ? AND ((table_name = 'entries' AND row_id IN ${entryIn}) OR (table_name = 'signals' AND row_id IN ${signalIn}))`,
      params: [ctx.ns, ids_, ctx.ns, ids_],
    },
    { label: "signals", table: "signals", where: `ns = ? AND source_entry_id IN ${entryIn}`, params: [ctx.ns, ids_] },
    { label: "vectors", table: "vectors", where: `ns = ? AND entry_id IN ${entryIn}`, params: [ctx.ns, ids_] },
    { label: "watch_state", table: "watch_state", where: `ns = ? AND entry_id IN ${entryIn}`, params: [ctx.ns, ids_] },
    {
      label: "asides",
      table: "asides",
      where: `ns = ? AND entry_id IN ${entryIn}`,
      params: [ctx.ns, jsonList([...ids, ...matchedJournal])],
    },
    {
      label: "events",
      table: "events",
      where: `ns = ? AND id IN ${entryIn}`,
      params: [ctx.ns, jsonList(matchedEvents)],
    },
    {
      label: "digests",
      table: "notifications",
      where: `ns = ? AND id IN (SELECT digest_id FROM notifications WHERE ns = ? AND entry_id IN ${entryIn})`,
      params: [ctx.ns, ctx.ns, ids_],
    },
    {
      label: "notifications",
      table: "notifications",
      where: `ns = ? AND entry_id IN ${entryIn}`,
      params: [ctx.ns, ids_],
    },
    {
      label: "journal_digests",
      table: "journal",
      where: `ns = ? AND type = 'digest' AND id IN (SELECT j.replaced_by FROM journal j WHERE j.ns = ? AND j.replaced_by IS NOT NULL
        AND (j.id IN ${entryIn} OR (j.type IN ('session_summary', 'open_thread') AND EXISTS (SELECT 1 FROM messages m
          WHERE m.ns = j.ns AND m.session_id = j.session_id AND m.id IN ${entryIn} AND m.seq BETWEEN j.from_seq AND j.to_seq))))`,
      params: [ctx.ns, ctx.ns, journalIds, sourceIds],
    },
    {
      label: "journal",
      table: "journal",
      where: `ns = ? AND ((type IN ('session_summary', 'open_thread') AND EXISTS (SELECT 1 FROM messages m
        WHERE m.ns = journal.ns AND m.session_id = journal.session_id AND m.id IN ${entryIn}
          AND m.seq BETWEEN journal.from_seq AND journal.to_seq))
        OR id IN ${entryIn})`,
      params: [ctx.ns, sourceIds, journalIds],
    },
    {
      label: "messages_redacted",
      table: "messages",
      where: `ns = ? AND id IN ${entryIn} AND content <> '${FORGOTTEN}'`,
      params: [ctx.ns, msgIds],
      redact: true,
    },
    { label: "entries", table: "entries", where: `ns = ? AND id IN ${entryIn}`, params: [ctx.ns, ids_] },
  ];

  const receipt = await erase(
    ctx,
    parts,
    { scope: "entry", subjectHash: null, targetId: entryId, requestedVia: opts.requestedVia ?? "api" },
    [...remembered, ...quotes],
  );
  await opts.afterForget?.(receipt, ids);
  await compact(ctx);
  return { receipt, entryIds: ids };
}

/**
 * "Forget everything about me" (§6.1): one batch removes every row about the subject in
 * every table, including history and the search index, plus inferences elsewhere that
 * were built on the subject's entries. The receipt holds only an HMAC of the subject.
 */
export async function forgetSubject(
  ctx: StoreContext,
  subject: string,
  secret: string,
  opts: { requestedVia?: RequestedVia } & ForgetHooks = {},
): Promise<ForgetResult> {
  const { rows } = await ctx.db.execute("SELECT id FROM entries WHERE ns = ? AND subject = ?", [ctx.ns, subject]);
  const own = rows.map((r) => String(r.id));
  const all = await cascade(ctx, own, false);
  const ownSet = new Set(own);
  const outside = jsonList(all.filter((id) => !ownSet.has(id)));

  const entryIn = "(SELECT id FROM entries WHERE ns = ? AND (subject = ? OR id IN (SELECT value FROM json_each(?))))";
  const entryParams = [ctx.ns, subject, outside];
  const signalIn = `(SELECT id FROM signals WHERE ns = ? AND (subject = ? OR source_entry_id IN ${entryIn}))`;
  const signalParams = [ctx.ns, subject, ...entryParams];
  const journalIn = "(SELECT id FROM journal WHERE ns = ? AND subject = ?)";
  const bySubject = (table: string): Part => ({
    label: table,
    table,
    where: "ns = ? AND subject = ?",
    params: [ctx.ns, subject],
  });

  const parts: Part[] = [
    {
      label: "history",
      table: "history",
      where: `ns = ? AND ((table_name = 'entries' AND row_id IN ${entryIn}) OR (table_name = 'signals' AND row_id IN ${signalIn}) OR (table_name = 'journal' AND row_id IN ${journalIn}))`,
      params: [ctx.ns, ...entryParams, ...signalParams, ctx.ns, subject],
    },
    { label: "signals", table: "signals", where: `ns = ? AND id IN ${signalIn}`, params: [ctx.ns, ...signalParams] },
    {
      label: "vectors",
      table: "vectors",
      where: `ns = ? AND entry_id IN ${entryIn}`,
      params: [ctx.ns, ...entryParams],
    },
    {
      label: "watch_state",
      table: "watch_state",
      where: `ns = ? AND entry_id IN ${entryIn}`,
      params: [ctx.ns, ...entryParams],
    },
    {
      label: "asides",
      table: "asides",
      where: `ns = ? AND (subject = ? OR entry_id IN ${entryIn})`,
      params: [ctx.ns, subject, ...entryParams],
    },
    {
      label: "messages",
      table: "messages",
      where: "ns = ? AND session_id IN (SELECT session_id FROM sessions WHERE ns = ? AND subject = ?)",
      params: [ctx.ns, ctx.ns, subject],
    },
    bySubject("journal"),
    bySubject("sessions"),
    bySubject("events"),
    bySubject("notifications"),
    bySubject("watch_feedback"),
    bySubject("entities"),
    bySubject("subjects"),
    bySubject("chapters"),
    bySubject("forgotten_messages"),
    { label: "entries", table: "entries", where: `ns = ? AND id IN ${entryIn}`, params: [ctx.ns, ...entryParams] },
  ];

  const receipt = await erase(ctx, parts, {
    scope: "subject",
    subjectHash: await hmacHex(secret, `${ctx.ns}\u0000${subject}`),
    targetId: null,
    requestedVia: opts.requestedVia ?? "api",
  });
  await opts.afterForget?.(receipt, all);
  await compact(ctx);
  return { receipt, entryIds: all };
}

export async function listErasures(ctx: StoreContext): Promise<ErasureReceipt[]> {
  const { rows } = await ctx.db.execute("SELECT * FROM erasures WHERE ns = ? ORDER BY created_at, id", [ctx.ns]);
  return rows.map((r) => ({
    id: String(r.id),
    ns: String(r.ns),
    subjectHash: (r.subject_hash as string | null) ?? null,
    scope: r.scope as ErasureReceipt["scope"],
    targetId: (r.target_id as string | null) ?? null,
    rowCounts: JSON.parse(String(r.row_counts_json)) as Record<string, number>,
    requestedVia: r.requested_via as RequestedVia,
    createdAt: String(r.created_at),
  }));
}

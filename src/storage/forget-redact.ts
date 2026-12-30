import type { Stmt } from "./driver.js";
import type { StoreContext } from "./entries.js";
import type { ErasureReceipt } from "../core/types.js";
import { normalizeQuote } from "./entries-validate.js";
import { hmacHex, jsonList, newId, normalizeText } from "../core/util.js";

export const FORGOTTEN = "[forgotten]";

const MAX_CASCADE = 10_000;

export interface Part {
  label: string;
  table: string;
  where: string;
  params: unknown[];
  redact?: boolean;
}

interface Redacted {
  id: string;
  user: string;
  content: string;
}

export async function notesOnlyAbout(ctx: StoreContext, subjects: string[], texts: string[]): Promise<string[]> {
  const forbidden = new Set(texts.map((t) => normalizeText(t)).filter(Boolean));
  if (!forbidden.size || !subjects.length) return [];
  const { rows } = await ctx.db.execute(
    `SELECT id, content FROM journal
      WHERE ns = ? AND type = 'note' AND archived_at IS NULL AND subject IN (SELECT value FROM json_each(?))
      LIMIT 500`,
    [ctx.ns, jsonList(subjects)],
  );
  return rows.filter((r) => forbidden.has(normalizeText(String(r.content)))).map((r) => String(r.id));
}

export async function eventsOnlyAbout(ctx: StoreContext, subjects: string[], texts: string[]): Promise<string[]> {
  const forbidden = new Set(texts.map((t) => normalizeText(t)).filter(Boolean));
  if (!forbidden.size || !subjects.length) return [];
  const { rows } = await ctx.db.execute(
    `SELECT id, data_json FROM events
      WHERE ns = ? AND subject IN (SELECT value FROM json_each(?))
      ORDER BY at DESC LIMIT 500`,
    [ctx.ns, jsonList(subjects)],
  );
  return rows.filter((r) => eventIsOnly(r.data_json, forbidden)).map((r) => String(r.id));
}

/** Journal rows written with one of these events in view: the notes that keep it, and what summarizes its moment. */
export async function journalAboutEvents(ctx: StoreContext, eventIds: string[]): Promise<string[]> {
  if (!eventIds.length) return [];
  const edge = (pick: "min" | "max") =>
    `(SELECT ${pick}(m.created_at) FROM messages m WHERE m.ns = j.ns AND m.session_id = j.session_id AND m.seq BETWEEN j.from_seq AND j.to_seq)`;
  const { rows } = await ctx.db.execute(
    `SELECT id FROM journal WHERE ns = ? AND evidence_event_id IN (SELECT value FROM json_each(?))
     UNION
     SELECT j.id FROM events ev JOIN journal j ON j.ns = ev.ns AND j.subject = ev.subject
      WHERE ev.ns = ? AND ev.id IN (SELECT value FROM json_each(?))
        AND j.type IN ('session_summary', 'open_thread') AND ev.at BETWEEN ${edge("min")} AND ${edge("max")}`,
    [ctx.ns, jsonList(eventIds), ctx.ns, jsonList(eventIds)],
  );
  return rows.map((r) => String(r.id));
}

/** Clears quotes cut from redacted messages, in the facts that survive and their history. */
export async function dropQuotes(ctx: StoreContext, redacted: Redacted[]): Promise<Stmt[]> {
  if (!redacted.length) return [];
  const { rows } = await ctx.db.execute(
    `SELECT h.row_id, h.version, h.content_json
       FROM entries e JOIN history h ON h.ns = e.ns AND h.table_name = 'entries' AND h.row_id = e.id
      WHERE e.ns = ? AND EXISTS (SELECT 1 FROM json_each(e.origin_msg_ids) o WHERE o.value IN (SELECT value FROM json_each(?)))`,
    [ctx.ns, jsonList(redacted.map((m) => m.id))],
  );
  const said = redacted.map((m) => normalizeQuote(m.content));
  return rows.flatMap((r) => {
    const version = JSON.parse(String(r.content_json)) as Record<string, unknown>;
    const { quote } = version;
    if (typeof quote !== "string" || !said.some((text) => text.includes(normalizeQuote(quote)))) return [];
    return [
      {
        sql: "UPDATE entries SET quote = NULL WHERE ns = ? AND id = ? AND quote = ?",
        params: [ctx.ns, r.row_id, quote],
      },
      {
        sql: "UPDATE history SET content_json = ? WHERE ns = ? AND table_name = 'entries' AND row_id = ? AND version = ?",
        params: [JSON.stringify({ ...version, quote: null }), ctx.ns, r.row_id, r.version],
      },
    ];
  });
}

function eventIsOnly(dataJson: unknown, forbidden: Set<string>): boolean {
  if (typeof dataJson !== "string" || !dataJson) return false;
  let data: unknown;
  try {
    data = JSON.parse(dataJson);
  } catch {
    return false;
  }
  if (typeof data === "string") return forbidden.has(normalizeText(data));
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const pieces: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (key === "source") continue;
    if ((key === "text" || key === "quote" || key === "data") && typeof value === "string") {
      if (value.trim()) pieces.push(value);
      continue;
    }
    return false;
  }
  return pieces.length > 0 && pieces.every((piece) => forbidden.has(normalizeText(piece)));
}

export async function messagesToRedact(ctx: StoreContext, originIds: string[]): Promise<Redacted[]> {
  if (!originIds.length) return [];
  const { rows } = await ctx.db.execute(
    `SELECT m.id, m.content, s.subject FROM messages m JOIN sessions s ON s.ns = m.ns AND s.session_id = m.session_id
      WHERE m.ns = ? AND m.content <> '${FORGOTTEN}' AND (
        m.id IN (SELECT value FROM json_each(?))
        OR (m.role = 'assistant' AND m.seq IN (
          SELECT (SELECT min(n.seq) FROM messages n WHERE n.ns = o.ns AND n.session_id = o.session_id AND n.seq > o.seq)
            FROM messages o WHERE o.ns = ? AND o.id IN (SELECT value FROM json_each(?)))))`,
    [ctx.ns, jsonList(originIds), ctx.ns, jsonList(originIds)],
  );
  return rows.map((r) => ({ id: String(r.id), user: String(r.subject), content: String(r.content) }));
}

export function forgottenHash(secret: string, ns: string, subject: string, text: string): Promise<string> {
  return hmacHex(secret, `${ns}\u0000${subject}\u0000${normalizeText(text)}`);
}

/**
 * For each text, whether it is a message a forget redacted (§6.2). Integrations call this
 * on the history the app resends, which still holds the original text.
 */
export async function forgottenFlags(
  ctx: StoreContext,
  secret: () => Promise<string>,
  subject: string,
  texts: string[],
): Promise<boolean[]> {
  const { rows } = await ctx.db.execute("SELECT hash FROM forgotten_messages WHERE ns = ? AND subject = ?", [
    ctx.ns,
    subject,
  ]);
  if (!rows.length) return texts.map(() => false);
  const known = new Set(rows.map((r) => String(r.hash)));
  const key = await secret();
  return Promise.all(texts.map(async (t) => !!t.trim() && known.has(await forgottenHash(key, ctx.ns, subject, t))));
}

export async function cascade(ctx: StoreContext, seed: string[], predecessors: boolean): Promise<string[]> {
  const found = new Set(seed);
  let frontier = [...seed];
  while (frontier.length) {
    const list = jsonList(frontier);
    const { rows } = await ctx.db.execute(
      `SELECT e.id FROM entries e, json_each(e.premise_ids) p
        WHERE e.ns = ? AND e.basis = 'inferred' AND e.premise_ids <> '[]' AND p.value IN (SELECT value FROM json_each(?))
       ${predecessors ? "UNION ALL SELECT id FROM entries WHERE ns = ? AND superseded_by IS NOT NULL AND superseded_by IN (SELECT value FROM json_each(?))" : ""}`,
      predecessors ? [ctx.ns, list, ctx.ns, list] : [ctx.ns, list],
    );
    frontier = [...new Set(rows.map((r) => String(r.id)).filter((id) => !found.has(id)))];
    for (const id of frontier) found.add(id);
    if (found.size > MAX_CASCADE)
      throw new Error(`forget: more than ${MAX_CASCADE} dependent entries; refusing a partial erasure`);
  }
  return [...found];
}

export async function erase(
  ctx: StoreContext,
  parts: Part[],
  meta: Pick<ErasureReceipt, "scope" | "subjectHash" | "targetId" | "requestedVia">,
  extra: Stmt[] = [],
): Promise<ErasureReceipt> {
  const id = newId("er", ctx.now());
  const createdAt = ctx.now().toISOString();
  const counts = parts.map((p) => `'${p.label}', (SELECT COUNT(*) FROM ${p.table} WHERE ${p.where})`).join(", ");

  const stmts: Stmt[] = [
    {
      sql: `INSERT INTO erasures (id, ns, subject_hash, scope, target_id, row_counts_json, requested_via, created_at)
            VALUES (?, ?, ?, ?, ?, json_object(${counts}), ?, ?)`,
      params: [
        id,
        ctx.ns,
        meta.subjectHash,
        meta.scope,
        meta.targetId,
        ...parts.flatMap((p) => p.params),
        meta.requestedVia,
        createdAt,
      ],
    },
    ...parts.map((p) =>
      p.redact
        ? { sql: `UPDATE ${p.table} SET content = '${FORGOTTEN}' WHERE ${p.where}`, params: p.params }
        : { sql: `DELETE FROM ${p.table} WHERE ${p.where}`, params: p.params },
    ),
    ...extra,
  ];
  await ctx.db.batch(stmts);

  const { rows } = await ctx.db.execute("SELECT row_counts_json FROM erasures WHERE id = ?", [id]);
  const rawCounts = rows[0]?.row_counts_json;
  return {
    id,
    ns: ctx.ns,
    ...meta,
    rowCounts: JSON.parse(typeof rawCounts === "string" ? rawCounts : "{}") as Record<string, number>,
    createdAt,
  };
}

const VACUUM_POSTGRES = `VACUUM ${["entries", "history", "journal", "messages", "notifications", "signals", "events", "vectors", "watch_state"].map((t) => `xavier.${t}`).join(", ")}`;

export async function compact(ctx: StoreContext): Promise<void> {
  if (ctx.db.dialect === "postgres") {
    await ctx.db.execute(VACUUM_POSTGRES).catch(() => undefined);
    return;
  }
  for (const index of ["entries_fts", "entries_trigram", "journal_fts"]) {
    try {
      await ctx.db.execute(`INSERT INTO ${index} (${index}) VALUES ('optimize')`);
    } catch {
      void 0;
    }
  }
  try {
    await ctx.db.execute("VACUUM");
  } catch {
    void 0;
  }
}

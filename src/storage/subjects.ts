import { guard } from "./cas.js";
import type { Stmt } from "./driver.js";
import { AUTHORITY_RANK, type StoreContext } from "./entries.js";
import { ConflictError, ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import type { Signal } from "../pipeline/signals.js";
import { validTimezone } from "../core/time.js";
import type { Actor } from "../core/types.js";

/** Per-subject settings (§2.1): the timezone resolves "yesterday" and renders the journal. */
export interface Subject {
  id: string;
  /** IANA zone. Until the app sets one, the memory's `timezone` option, then UTC. */
  timezone: string;
  locale: string | null;
  /** Set once `users.merge` moved this subject into another; writes for it land there. */
  mergedInto: string | null;
}

export async function getSubject(ctx: StoreContext, id: string): Promise<Subject> {
  const { rows } = await ctx.db.execute(
    "SELECT timezone, locale, merged_into FROM subjects WHERE ns = ? AND subject = ?",
    [ctx.ns, id],
  );
  const row = rows[0];
  return {
    id,
    timezone: validTimezone(typeof row?.timezone === "string" ? row.timezone : ctx.timezone),
    locale: typeof row?.locale === "string" ? row.locale : null,
    mergedInto: typeof row?.merged_into === "string" ? row.merged_into : null,
  };
}

/** The subject a write for `id` belongs to: itself, or the one it was merged into. */
export async function resolveSubject(ctx: StoreContext, id: string): Promise<string> {
  const { rows } = await ctx.db.execute("SELECT merged_into FROM subjects WHERE ns = ? AND subject = ?", [ctx.ns, id]);
  return typeof rows[0]?.merged_into === "string" ? rows[0].merged_into : id;
}

const MOVED = [
  "journal",
  "sessions",
  "entities",
  "events",
  "asides",
  "watch_state",
  "notifications",
  "chapters",
] as const;

export interface MergeResult {
  /** Entries moved, archived duplicates included. */
  entries: number;
  /** Values of `from` that lost to one `into` already had, or the other way round. */
  signalsClosed: number;
}

/**
 * Moves everything `from` has to `into` in one batch (§8): an anonymous visitor who signs
 * up. Duplicate entries are archived, not deleted (I3); where both have a value for a
 * signal, the higher authority wins, then the newer (I5). `from` is kept as a pointer, so
 * later writes for it land on `into`.
 */
export async function mergeSubjects(
  rt: Runtime,
  from: string,
  into: string,
  actor: Actor = { author: "app" },
): Promise<MergeResult> {
  const { ctx } = rt;
  const issues: string[] = [];
  if (!from.trim() || !into.trim()) issues.push("merge needs two user ids");
  else if (from === into) issues.push("a user cannot be merged into itself");
  if (issues.length) throw new ValidationError(issues);
  const [a, b] = await Promise.all([getSubject(ctx, from), getSubject(ctx, into)]);
  if (a.mergedInto) throw new ValidationError([`${from} was already merged into ${a.mergedInto}`]);
  if (b.mergedInto) throw new ValidationError([`${into} was merged into ${b.mergedInto}; merge into that instead`]);

  const { ns } = ctx;
  const at = ctx.now().toISOString();
  const stmts: Stmt[] = await rt.store.mergeStmts(from, into, actor);
  const entries = stmts.filter((s) => s.sql.startsWith("UPDATE entries")).length;

  const [mine, theirs] = await Promise.all([rt.signals.list(from), rt.signals.list(into)]);
  const held = new Map(theirs.map((s) => [s.key, s]));
  let signalsClosed = 0;
  const beats = (x: Signal, y: Signal) =>
    AUTHORITY_RANK[x.author] - AUTHORITY_RANK[y.author] ||
    x.validFrom.localeCompare(y.validFrom) ||
    x.id.localeCompare(y.id);
  for (const s of mine) {
    const other = held.get(s.key);
    if (!other) continue;
    const [win, lose] = beats(s, other) > 0 ? [s, other] : [other, s];
    signalsClosed++;
    stmts.push(guard("signals", ns, lose.id, lose.version), {
      sql: "UPDATE signals SET status = 'superseded', superseded_by = ?, valid_to = ?, version = version + 1 WHERE ns = ? AND id = ?",
      params: [win.id, at, ns, lose.id],
    });
  }
  stmts.push({ sql: "UPDATE signals SET subject = ? WHERE ns = ? AND subject = ?", params: [into, ns, from] });

  stmts.push({
    sql: `UPDATE chapters SET ended_at = ?, updated_at = ?
           WHERE ns = ? AND subject = ? AND ended_at IS NULL
             AND EXISTS (SELECT 1 FROM chapters c WHERE c.ns = ? AND c.subject = ? AND c.ended_at IS NULL)`,
    params: [at, at, ns, from, ns, into],
  });
  for (const table of MOVED)
    stmts.push({ sql: `UPDATE ${table} SET subject = ? WHERE ns = ? AND subject = ?`, params: [into, ns, from] });
  stmts.push(
    {
      sql: `INSERT INTO forgotten_messages (ns, subject, hash, created_at) SELECT ns, ?, hash, created_at FROM forgotten_messages
              WHERE ns = ? AND subject = ? ON CONFLICT (ns, subject, hash) DO NOTHING`,
      params: [into, ns, from],
    },
    { sql: "DELETE FROM forgotten_messages WHERE ns = ? AND subject = ?", params: [ns, from] },
    {
      sql: `INSERT INTO watch_feedback (ns, subject, category, sent, opened, useful, dismissed, ignored)
              SELECT ns, ?, category, sent, opened, useful, dismissed, ignored FROM watch_feedback WHERE ns = ? AND subject = ?
              ON CONFLICT (ns, subject, category) DO UPDATE SET sent = watch_feedback.sent + excluded.sent, opened = watch_feedback.opened + excluded.opened,
                useful = watch_feedback.useful + excluded.useful, dismissed = watch_feedback.dismissed + excluded.dismissed, ignored = watch_feedback.ignored + excluded.ignored`,
      params: [into, ns, from],
    },
    { sql: "DELETE FROM watch_feedback WHERE ns = ? AND subject = ?", params: [ns, from] },
    {
      sql: `INSERT INTO subjects (ns, subject, timezone, locale) VALUES (?, ?, ?, ?) ON CONFLICT (ns, subject) DO UPDATE SET
              timezone = coalesce(subjects.timezone, excluded.timezone), locale = coalesce(subjects.locale, excluded.locale)`,
      params: [ns, into, a.timezone === "UTC" ? null : a.timezone, a.locale],
    },
    {
      sql: "INSERT INTO subjects (ns, subject, merged_into) VALUES (?, ?, ?) ON CONFLICT (ns, subject) DO UPDATE SET merged_into = excluded.merged_into",
      params: [ns, from, into],
    },
    { sql: "UPDATE subjects SET merged_into = ? WHERE ns = ? AND merged_into = ?", params: [into, ns, from] },
    { sql: "DELETE FROM cas_guard" },
  );

  const keys = [...new Set([...mine, ...theirs].map((s) => s.key))];
  const done = await rt.signals.track(
    keys.flatMap((key) => [
      { user: from, key },
      { user: into, key },
    ]),
  );
  try {
    await ctx.db.batch(stmts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/xavier_cas_conflict|signals_current|entries_active_hash|UNIQUE/.test(message)) {
      throw new ConflictError(`${from} or ${into} changed during the merge; try again`);
    }
    throw err;
  }
  await done();
  return { entries, signalsClosed };
}

/** Sets the fields given and keeps the others. An unknown timezone is rejected, not stored. */
export async function setSubject(
  ctx: StoreContext,
  id: string,
  settings: { timezone?: string; locale?: string },
): Promise<Subject> {
  const issues: string[] = [];
  if (!id.trim()) issues.push("user id is empty");
  if (settings.timezone !== undefined && validTimezone(settings.timezone) !== settings.timezone) {
    issues.push(`unknown timezone: ${settings.timezone}`);
  }
  if (issues.length) throw new ValidationError(issues);
  await ctx.db.execute(
    `INSERT INTO subjects (ns, subject, timezone, locale) VALUES (?, ?, ?, ?)
     ON CONFLICT (ns, subject) DO UPDATE SET
       timezone = coalesce(excluded.timezone, subjects.timezone),
       locale = coalesce(excluded.locale, subjects.locale)`,
    [ctx.ns, id, settings.timezone ?? null, settings.locale ?? null],
  );
  return getSubject(ctx, id);
}

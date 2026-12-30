import type { Runtime } from "../core/runtime.js";
import { nextOccurrence } from "../core/time.js";
import type { Entry, Kind, OccasionTone } from "../core/types.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import { subjectTimezone } from "./recall.js";

/** A recurring date and when it next comes round (§3.9.5). */
export interface Occasion {
  entry: Entry;
  /** The next local date it falls on, YYYY-MM-DD in the subject's timezone. */
  date: string;
  /** Days from today: 0 is today. */
  days: number;
}

export interface Thread {
  id: string;
  content: string;
  createdAt: string;
}

const STATIC_KINDS: readonly Kind[] = ["identity", "attribute", "relationship", "preference", "instruction"];
export const DYNAMIC_KINDS: readonly Kind[] = ["state", "commitment", "goal", "watch"];

/**
 * Active entries with a recurring date whose next occurrence is within `days` (§3.9.5),
 * soonest first. `never` occasions are only returned when asked for by tone.
 */
export async function occasions(
  rt: Runtime,
  subject: string,
  days: number,
  tones: readonly OccasionTone[] = ["celebrate", "quiet"],
): Promise<Occasion[]> {
  const { ctx } = rt;
  if (!tones.length) return [];
  const [entries, tz] = await Promise.all([
    active(
      rt,
      `e.subject = ? AND e.recurs_on IS NOT NULL AND coalesce(e.occasion_tone, 'quiet') IN (${tones.map(() => "?").join(", ")})`,
      [subject, ...tones],
    ),
    subjectTimezone(ctx, subject),
  ]);
  const now = ctx.now();
  return entries
    .flatMap((entry) => (entry.recursOn ? [{ entry, ...nextOccurrence(entry.recursOn, now, tz) }] : []))
    .filter((o) => o.days <= days)
    .sort((a, b) => a.days - b.days || a.entry.id.localeCompare(b.entry.id));
}

export async function openThread(rt: Runtime, subject: string): Promise<Thread | undefined> {
  const { ctx } = rt;
  const now = ctx.now();
  const idle = rt.opts.sessions.idleMinutes * 60_000;
  const { rows } = await ctx.db.execute(
    `SELECT j.id, j.content, j.created_at,
            (SELECT m.created_at FROM messages m WHERE m.seq = j.to_seq AND m.ns = j.ns) AS ended,
            (SELECT min(m.created_at) FROM messages m WHERE m.ns = j.ns AND m.session_id = j.session_id AND m.seq > j.to_seq) AS resumed
       FROM journal j
      WHERE j.ns = ? AND j.subject = ? AND j.type = 'open_thread' AND coalesce(j.holder, 'user') = 'user'
        AND j.archived_at IS NULL AND j.offered_at IS NULL
        AND (j.expires_at IS NULL OR j.expires_at > ?)
      ORDER BY j.created_at DESC, j.id DESC LIMIT 5`,
    [ctx.ns, subject, now.toISOString()],
  );
  for (const r of rows) {
    const ended = typeof r.ended === "string" ? Date.parse(r.ended) : 0;
    const resumed = typeof r.resumed === "string" ? Date.parse(r.resumed) : now.getTime();
    if (resumed - ended >= idle)
      return { id: String(r.id), content: String(r.content), createdAt: String(r.created_at) };
  }
  return undefined;
}

/** Every active rule the user stated or confirmed, for `prompt()` and every brief (I14, I16). */
export async function userRules(rt: Runtime, subject: string): Promise<Entry[]> {
  return activeScoped(rt, subject, "e.kind = 'instruction' AND e.rule_confirmed IS NOT NULL");
}

export async function storedIds(rt: Runtime, subject: string): Promise<{ id: string; path: string }[]> {
  const { ctx } = rt;
  const iso = ctx.now().toISOString();
  const { rows } = await ctx.db.execute(
    `SELECT seq, id, path FROM entries
      WHERE ns = ? AND subject = ? AND status = 'active' AND kind <> 'rapport' AND (expires_at IS NULL OR expires_at > ?)
     UNION ALL
     SELECT seq, id, path FROM entries
      WHERE ns = ? AND subject IS NULL AND status = 'active' AND kind <> 'rapport' AND (expires_at IS NULL OR expires_at > ?)
     ORDER BY seq DESC LIMIT 2000`,
    [ctx.ns, subject, iso, ctx.ns, iso],
  );
  return rows.map((r) => ({ id: String(r.id), path: String(r.path) }));
}

export async function coreEntries(rt: Runtime, subject: string): Promise<Entry[]> {
  return activeScoped(rt, subject, "e.path = 'MEMORY.md'");
}

export async function peerEntries(rt: Runtime, subject: string): Promise<Entry[]> {
  const kinds = [...STATIC_KINDS, ...DYNAMIC_KINDS];
  return active(
    rt,
    `e.path = ? AND e.subject = ? AND e.basis = 'explicit'
     AND e.kind IN (${kinds.map(() => "?").join(", ")})
     AND (e.kind NOT IN ('commitment', 'goal') OR coalesce(e.loop_state, 'open') = 'open')
     AND (e.kind NOT IN ('watch', 'routine') OR NOT EXISTS (
       SELECT 1 FROM watch_state w WHERE w.ns = e.ns AND w.entry_id = e.id AND w.stop_reason IS NOT NULL))`,
    [`peers/${subject}.md`, subject, ...kinds],
  );
}

async function activeScoped(rt: Runtime, subject: string, where: string): Promise<Entry[]> {
  const { ctx } = rt;
  const iso = ctx.now().toISOString();
  const arm = (scope: string) =>
    `SELECT ${ENTRY_SELECT} FROM entries e
      WHERE e.ns = ? AND ${scope} AND e.status = 'active' AND (e.expires_at IS NULL OR e.expires_at > ?) AND ${where}`;
  const { rows } = await ctx.db.execute(`${arm("e.subject = ?")} UNION ALL ${arm("e.subject IS NULL")}`, [
    ctx.ns,
    subject,
    iso,
    ctx.ns,
    iso,
  ]);
  return rows.map(rowToEntry);
}

async function active(rt: Runtime, where: string, params: unknown[]): Promise<Entry[]> {
  const { ctx } = rt;
  const { rows } = await ctx.db.execute(
    `SELECT ${ENTRY_SELECT} FROM entries e
      WHERE e.ns = ? AND e.status = 'active' AND (e.expires_at IS NULL OR e.expires_at > ?) AND ${where}`,
    [ctx.ns, ctx.now().toISOString(), ...params],
  );
  return rows.map(rowToEntry);
}

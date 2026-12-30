import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import type { Runtime } from "../core/runtime.js";
import type { Entry } from "../core/types.js";

const DAY_MS = 86_400_000;
/** At most this many breaks in one pass. "A few", never a stream. */
export const BREAKS_PER_TICK = 2;
const RAISED = "('pending', 'sending', 'delivered', 'digested', 'merged', 'suppressed')";
const HABIT_WHERE = `e.status = 'active' AND e.kind = 'attribute' AND e.basis = 'inferred'
        AND e.trigger = 'cue' AND e.last_seen_at IS NOT NULL AND e.period_days IS NOT NULL`;

/** Whole days since the habit last happened; 0 when that is today or in the future. */
export function daysSince(lastSeenAt: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - Date.parse(lastSeenAt)) / DAY_MS));
}

function breakAfterDays(periodDays: number): number {
  return periodDays + Math.max(1, Math.round(periodDays / 2));
}

/** A gap in days, said the way a person would: days up close, weeks once it is a while. */
export function gap(days: number): string {
  if (days < 14) return `about ${days} day${days === 1 ? "" : "s"}`;
  return `about ${Math.round(days / 7)} weeks`;
}

/** §3.8: the pattern has been absent past its period and grace, so a break is due. */
export function habitDue(e: Entry, now: Date): boolean {
  if (e.lastSeenAt == null || e.periodDays == null) return false;
  return daysSince(e.lastSeenAt, now) >= breakAfterDays(e.periodDays);
}

/** The dedup key: one break per absence, not per day. Moving the baseline starts a new one. */
export function breakKey(e: Entry): string {
  return `break:${e.id}:${e.lastSeenAt}`;
}

/** Active habit rows that carry a baseline, oldest baseline first. */
export async function baselineHabits(ctx: Runtime["ctx"]): Promise<Entry[]> {
  const { rows } = await ctx.db.execute(
    `SELECT ${ENTRY_SELECT} FROM entries e
      WHERE e.ns = ? AND ${HABIT_WHERE}
      ORDER BY e.last_seen_at, e.id`,
    [ctx.ns],
  );
  return rows.map(rowToEntry);
}

/** A habit with a baseline, and how often it was already offered as an aside (§3.8). */
export async function habitCandidates(
  ctx: Runtime["ctx"],
  subject: string,
  sessionId: string | null,
): Promise<{ entry: Entry; shown: number; shownHere: number }[]> {
  const { rows } = await ctx.db.execute(
    `SELECT ${ENTRY_SELECT},
            (SELECT COUNT(*) FROM asides a WHERE a.ns = e.ns AND a.entry_id = e.id AND a.entry_version = e.version) AS shown,
            (SELECT COUNT(*) FROM asides a WHERE a.ns = e.ns AND a.entry_id = e.id AND a.session_id IS NOT DISTINCT FROM ?) AS shown_here
       FROM entries e
      WHERE e.ns = ? AND e.subject = ? AND ${HABIT_WHERE}
      ORDER BY e.last_seen_at, e.id`,
    [sessionId, ctx.ns, subject],
  );
  return rows.map((row) => ({
    entry: rowToEntry(row),
    shown: Number(row.shown ?? 0),
    shownHere: Number(row.shown_here ?? 0),
  }));
}

/** Whether this absence was already offered in the block this cycle. */
export async function offeredAsAside(ctx: Runtime["ctx"], e: Entry): Promise<boolean> {
  const { rows } = await ctx.db.execute(
    "SELECT 1 FROM asides WHERE ns = ? AND entry_id = ? AND shown_at >= ? LIMIT 1",
    [ctx.ns, e.id, e.lastSeenAt],
  );
  return rows.length > 0;
}

/** Whether this absence already has a notification: the host will tell them, or has. */
export async function breakNotified(ctx: Runtime["ctx"], e: Entry): Promise<boolean> {
  const { rows } = await ctx.db.execute(
    `SELECT 1 FROM notifications WHERE ns = ? AND entry_id = ? AND event_key = ? AND status IN ${RAISED} LIMIT 1`,
    [ctx.ns, e.id, breakKey(e)],
  );
  return rows.length > 0;
}

/** The subject's session is marked sensitive: nothing else is said about them (§3.8). */
export async function sensitiveSubject(ctx: Runtime["ctx"], subject: string): Promise<boolean> {
  const { rows } = await ctx.db.execute(
    "SELECT tone FROM sessions WHERE ns = ? AND subject = ? ORDER BY last_message_at DESC NULLS LAST LIMIT 1",
    [ctx.ns, subject],
  );
  return rows[0]?.tone === "sensitive";
}

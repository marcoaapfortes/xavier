import { checkRules, keywords, overlap } from "../agent/rules.js";
import type { Runtime } from "../core/runtime.js";
import { atLocalTime, hhmm, isDateOnly, wallDate, wallMinutes } from "../core/time.js";
import { dueTime } from "./jobs-schedule.js";
import { userRules } from "../recall/instructions.js";
import type { Window } from "./gate-types.js";
import type { JobRow } from "./jobs.js";

const ACTIVE_HOURS_MIN_MESSAGES = 30;
const ACTIVE_HOURS_DAYS = 60;
const MIN_WINDOW_MIN = 4 * 60;
const DAY_MS = 86_400_000;
const ON_TIME_MS = 3_600_000;
const STAND_IN_WAIT_MS = 120_000;
const NOT_YET = /\b(still|yet|waiting|wait|haven'?t|hasn'?t|didn'?t|isn'?t|not|no|when|whether|if)\b|\?/;

/** Whether a new implicit job of this kind is ruled out before it is created ("don't track my emails unless I ask"). */
export async function implicitAllowed(
  rt: Runtime,
  subject: string,
  job: Pick<JobRow, "text" | "body" | "category" | "hint">,
): Promise<string | null> {
  const mode = rt.opts.proactive;
  if (mode !== "implicit") return `proactive is "${mode}": implicit watches are off`;
  const { blockedBy } = checkRules(await userRules(rt, subject), { ...job, origin: "implicit" });
  return blockedBy ? `the user's rule [${blockedBy.id}] rules it out` : null;
}

/**
 * The subject's delivery hours in local minutes: the configured hours, narrowed to the
 * hours the user is actually active once enough recent messages show them; never wider.
 * Hours the app chose itself are kept as they are.
 */
export async function deliveryWindow(rt: Runtime, subject: string, tz: string): Promise<Window> {
  const { from, to } = rt.opts.notifications.hours;
  const base = { from: toMinutes(from), to: toMinutes(to) };
  if (!rt.opts.notifications.adaptHours) return base;
  const since = new Date(rt.ctx.now().getTime() - ACTIVE_HOURS_DAYS * DAY_MS).toISOString();
  const { rows } = await rt.ctx.db.execute(
    `SELECT m.created_at FROM sessions s CROSS JOIN messages m ON m.ns = s.ns AND m.session_id = s.session_id
      WHERE s.ns = ? AND s.subject = ? AND m.role = 'user' AND m.created_at >= ? ORDER BY m.seq DESC LIMIT 500`,
    [rt.ctx.ns, subject, since],
  );
  if (rows.length < ACTIVE_HOURS_MIN_MESSAGES) return base;
  const mins = rows.map((r) => wallMinutes(new Date(String(r.created_at)), tz)).sort((a, b) => a - b);
  const p = (q: number) => mins[Math.min(mins.length - 1, Math.floor(q * mins.length))] ?? 0;
  const narrowed = {
    from: Math.max(base.from, Math.floor(p(0.1) / 30) * 30),
    to: Math.min(base.to, Math.ceil(p(0.9) / 30) * 30 + 30),
  };
  return narrowed.to - narrowed.from >= MIN_WINDOW_MIN ? narrowed : base;
}

function toMinutes(t: string): number {
  const [h, m] = t.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** The first instant at or after `at` inside the window. */
export function nextAllowed(at: Date, w: Window, tz: string): Date {
  const m = wallMinutes(at, tz);
  if (m >= w.from && m < w.to) return at;
  const day = wallDate(at, tz);
  return atLocalTime(m < w.from ? day : { ...day, d: day.d + 1 }, hhmm(w.from), tz);
}

export async function busyUntil(rt: Runtime, subject: string): Promise<Date | null> {
  if (!rt.availability) return null;
  try {
    const r = await rt.availability(subject);
    if (!r?.busyUntil) return null;
    const t = new Date(r.busyUntil);
    return Number.isNaN(t.getTime()) || t.getTime() <= rt.ctx.now().getTime() ? null : t;
  } catch (err) {
    rt.fail("availability", err);
    return null;
  }
}

/**
 * Gate step 7: the user already knows. A user message since `since` that shares at least
 * two of the job's words ("John replied to my proposal") means telling them is noise.
 */
export async function alreadyKnown(rt: Runtime, job: Pick<JobRow, "text" | "user">, since: string): Promise<boolean> {
  const words = keywords(job.text);
  if (words.size < 2) return false;
  const { rows } = await rt.ctx.db.execute(
    `SELECT m.content FROM sessions s CROSS JOIN messages m ON m.ns = s.ns AND m.session_id = s.session_id
      WHERE s.ns = ? AND s.subject = ? AND m.role = 'user' AND m.created_at >= ? ORDER BY m.seq DESC LIMIT 50`,
    [rt.ctx.ns, job.user, since],
  );
  return rows.some(
    (r) => !NOT_YET.test(String(r.content).toLowerCase()) && overlap(keywords(String(r.content)), words) >= 2,
  );
}

/** The reason recorded for something sent when the user asked for it; it is outside the daily cap. */
export const ON_TIME = "on time: the user asked for it then";

/**
 * Whether a reminder or a promise is at its own time (I19). `hour`: the hour it was set for, or up
 * to an hour later, so delivery hours and availability do not hold it. `day`: it has a date and no
 * time, so it waits for delivery hours that day. Later follow-ups are neither.
 */
export function onTime(
  job: { kind: string; origin: string; dueAt: string | null; snoozedUntil: string | null },
  now: Date,
  tz: string,
): "hour" | "day" | null {
  if (job.origin !== "explicit" || (job.kind !== "reminder" && job.kind !== "promise")) return null;
  const asked = job.snoozedUntil ?? job.dueAt;
  if (!asked) return null;
  const late = now.getTime() - Date.parse(dueTime(asked, tz));
  if (late < 0) return null;
  if (isDateOnly(asked, tz)) return now.getTime() < Date.parse(asked) ? "day" : null;
  return late <= ON_TIME_MS ? "hour" : null;
}

/**
 * A stand-in (an MCP server, a mirror) shares the database with the app the user is talking to.
 * It leaves work asked for in one of that app's conversations alone for two minutes, so the app
 * answers there; if the app is closed, the stand-in takes it. Its one parameter is `standInParam`.
 */
export const standInSql = (table: string, time: string): string =>
  `AND (${table}.deliver_to IS NULL OR ${table}.${time} <= ? OR NOT EXISTS
        (SELECT 1 FROM sessions s WHERE s.ns = ${table}.ns AND s.session_id = ${table}.deliver_to))`;
export const standInParam = (now: Date): string => new Date(now.getTime() - STAND_IN_WAIT_MS).toISOString();

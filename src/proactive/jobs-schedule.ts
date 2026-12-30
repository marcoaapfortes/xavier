import { ValidationError } from "../core/errors.js";
import { atLocalTime, isDateOnly, nextOccurrence, wallDate } from "../core/time.js";
import { BACKOFF_HOURS, OCCASION_LEAD_DAYS, WEEKDAYS, type JobRow, type Schedule, type Weekday } from "./jobs-types.js";

const OCCASION_AT = "10:00";
const DAY_AT = "09:00";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function firstRun(job: JobRow, now: Date, tz: string): string | null {
  const s = job.schedule;
  if (s.type === "due") return job.dueAt ? dueTime(job.dueAt, tz) : null;
  if (s.type === "yearly") return job.recursOn ? occasionTime(job.recursOn, job.watermark, now, tz) : null;
  if (s.type === "backoff") return new Date(now.getTime() + (BACKOFF_HOURS[0] ?? 1) * HOUR_MS).toISOString();
  return nextScheduled(s, now, tz);
}

/** The next run of a calendar schedule after `after`, or null when it has none (a past `once`). */
export function nextScheduled(s: Schedule, after: Date, tz: string): string | null {
  switch (s.type) {
    case "interval":
      return new Date(after.getTime() + s.hours * HOUR_MS).toISOString();
    case "once":
      return Date.parse(s.at) > after.getTime() ? s.at : null;
    case "daily":
    case "weekly":
    case "monthly": {
      const today = wallDate(after, tz);
      for (let i = 0; i < 62; i++) {
        const day = new Date(Date.UTC(today.y, today.m - 1, today.d + i));
        const w = { y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate() };
        if (s.type === "weekly" && WEEKDAYS[day.getUTCDay()] !== s.day) continue;
        if (s.type === "monthly") {
          const last = new Date(Date.UTC(w.y, w.m, 0)).getUTCDate();
          if (w.d !== Math.min(s.day, last)) continue;
        }
        const at = atLocalTime(w, s.at, tz);
        if (at.getTime() > after.getTime()) return at.toISOString();
      }
      return null;
    }
    case "backoff":
    case "due":
    case "yearly":
      return null;
  }
}

/** A due date at local midnight is a date, not a time: it fires at 09:00 on that day. */
export function dueTime(dueAt: string, tz: string): string {
  if (!isDateOnly(dueAt, tz)) return dueAt;
  return atLocalTime(wallDate(new Date(Date.parse(dueAt) - 1), tz), DAY_AT, tz).toISOString();
}

/** `OCCASION_LEAD_DAYS` before the next occurrence not already noted, at 10:00; right away when closer. */
export function occasionTime(recursOn: string, noted: string | null, now: Date, tz: string): string {
  let next = nextOccurrence(recursOn, now, tz);
  if (next.date === noted)
    next = nextOccurrence(recursOn, new Date(Date.parse(`${next.date}T12:00:00Z`) + 2 * DAY_MS), tz);
  const [y, m, d] = next.date.split("-").map(Number) as [number, number, number];
  const at = atLocalTime({ y, m, d: d - OCCASION_LEAD_DAYS }, OCCASION_AT, tz);
  return at.getTime() > now.getTime() ? at.toISOString() : now.toISOString();
}

/** A schedule from an object or a short phrase ("every 2h", "daily 09:00", "weekly monday 09:00", "monthly 1 09:00"). */
export function parseSchedule(input: Schedule | string): Schedule {
  const raw: unknown = input;
  if (typeof raw === "string") return parsePhrase(raw);
  if (raw == null || typeof raw !== "object") {
    throw new ValidationError(["schedule type must be backoff, interval, daily, weekly, monthly or once"]);
  }
  const s = raw as Schedule;
  const issues: string[] = [];
  const time = (t: unknown) => {
    if (typeof t !== "string" || !TIME.test(t)) issues.push("at is a time like 09:00");
  };
  switch (s.type) {
    case "backoff":
    case "due":
    case "yearly":
      break;
    case "interval":
      if (!(typeof s.hours === "number" && s.hours >= 1 && s.hours <= 24 * 31))
        issues.push("hours must be from 1 to 744");
      break;
    case "daily":
      time(s.at);
      break;
    case "weekly":
      if (!WEEKDAYS.includes(s.day)) issues.push(`day must be one of ${WEEKDAYS.join(", ")}`);
      time(s.at);
      break;
    case "monthly":
      if (!(Number.isInteger(s.day) && s.day >= 1 && s.day <= 31)) issues.push("day must be from 1 to 31");
      time(s.at);
      break;
    case "once":
      if (typeof s.at !== "string" || Number.isNaN(Date.parse(s.at))) issues.push("at must be an ISO time");
      break;
    default:
      issues.push("schedule type must be backoff, interval, daily, weekly, monthly or once");
  }
  if (issues.length) throw new ValidationError(issues);
  return s.type === "once" ? { type: "once", at: new Date(s.at).toISOString() } : s;
}

function parsePhrase(text: string): Schedule {
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  let m = /^every (\d+) ?(h|hours?|d|days?)$/.exec(t);
  if (m?.[1] && m[2]) return parseSchedule({ type: "interval", hours: Number(m[1]) * (m[2].startsWith("d") ? 24 : 1) });
  m = /^(?:daily|every day)(?: at)? (\d{1,2}:\d{2})$/.exec(t);
  if (m?.[1]) return parseSchedule({ type: "daily", at: m[1].padStart(5, "0") });
  m = /^(?:weekly|every) (sunday|monday|tuesday|wednesday|thursday|friday|saturday)(?: at)? (\d{1,2}:\d{2})$/.exec(t);
  if (m?.[1] && m[2]) return parseSchedule({ type: "weekly", day: m[1] as Weekday, at: m[2].padStart(5, "0") });
  m = /^monthly (?:on )?(\d{1,2})(?: at)? (\d{1,2}:\d{2})$/.exec(t);
  if (m?.[1] && m[2]) return parseSchedule({ type: "monthly", day: Number(m[1]), at: m[2].padStart(5, "0") });
  if (t === "backoff") return { type: "backoff" };
  throw new ValidationError([
    `not a schedule: "${text}"; use "every 2h", "daily 09:00", "weekly monday 09:00" or "monthly 1 09:00"`,
  ]);
}

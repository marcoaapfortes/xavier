export interface TimeRange {
  /** Inclusive start, ISO 8601 UTC. */
  from: string;
  /** Exclusive end, ISO 8601 UTC. */
  to: string;
  /** "filter" when the query asks for a time ("what did I say yesterday"); otherwise a boost. */
  mode: "filter" | "boost";
}

export interface Wall {
  y: number;
  m: number;
  d: number;
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const DAY_MS = 86_400_000;

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

/**
 * A memoized `Intl.DateTimeFormat`: constructing one costs far more than using it, and the
 * reviewer formats a timestamp per message (§3.5). Keyed by locale and options.
 */
export function dateFormatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}\u0000${JSON.stringify(options)}`;
  let f = FORMATTERS.get(key);
  if (!f) FORMATTERS.set(key, (f = new Intl.DateTimeFormat(locale, options)));
  return f;
}

/** Falls back to UTC for a missing or unknown zone. */
export function validTimezone(tz: string | null | undefined): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

function offsetMs(at: number, tz: string): number {
  const parts = dateFormatter("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (
    Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) - Math.floor(at / 1000) * 1000
  );
}

/** The calendar date at `at` in `tz`. */
export function wallDate(at: Date, tz: string): Wall {
  const local = new Date(at.getTime() + offsetMs(at.getTime(), tz));
  return { y: local.getUTCFullYear(), m: local.getUTCMonth() + 1, d: local.getUTCDate() };
}

/** The UTC instant of local midnight on `w` in `tz` (normalizes overflowing months and days). */
export function startOfDay(w: Wall, tz: string): Date {
  const wall = Date.UTC(w.y, w.m - 1, w.d);
  let guess = wall - offsetMs(wall, tz);
  guess = wall - offsetMs(guess, tz);
  return new Date(guess);
}

function range(from: Wall, to: Wall, tz: string, mode: TimeRange["mode"]): TimeRange {
  return { from: startOfDay(from, tz).toISOString(), to: startOfDay(to, tz).toISOString(), mode };
}

function addDays(w: Wall, n: number): Wall {
  const t = new Date(Date.UTC(w.y, w.m - 1, w.d) + n * DAY_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function weekStart(w: Wall): Wall {
  const dow = (new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay() + 6) % 7;
  return addDays(w, -dow);
}

const ASKS_FOR_TIME = /\b(when|what|which|did|was|were)\b/;

/**
 * Finds one time expression in `query`: today, yesterday, last/this week|month|year,
 * N days|weeks|months ago, in <month> [year], in <year>. Returns null when there is none.
 */
export function parseTimeRange(query: string, now: Date, tz: string): TimeRange | null {
  const q = query.normalize("NFKC").toLowerCase();
  const zone = validTimezone(tz);
  const today = wallDate(now, zone);
  const mode: TimeRange["mode"] = ASKS_FOR_TIME.test(q) ? "filter" : "boost";
  let m: RegExpExecArray | null;

  if (/\btoday\b/.test(q)) return range(today, addDays(today, 1), zone, mode);
  if (/\byesterday\b/.test(q)) return range(addDays(today, -1), today, zone, mode);

  if ((m = /\b(last|this|past) (week|month|year)\b/.exec(q))) {
    const [, which, unit] = m as unknown as [string, string, string];
    let start: Wall =
      unit === "week" ? weekStart(today) : unit === "month" ? { ...today, d: 1 } : { y: today.y, m: 1, d: 1 };
    const next = (w: Wall, k: number): Wall =>
      unit === "week"
        ? addDays(w, 7 * k)
        : unit === "month"
          ? { y: w.y, m: w.m + k, d: 1 }
          : { y: w.y + k, m: 1, d: 1 };
    if (which === "this") return range(start, next(start, 1), zone, mode);
    start = next(start, -1);
    return range(start, next(start, 1), zone, mode);
  }

  if ((m = /\b(\d{1,3}|a|an|one|two|three|four|five|six) (day|week|month)s? ago\b/.exec(q))) {
    const words: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    const [, qty = "", unit = ""] = m;
    const n = words[qty] ?? Number(qty);
    if (unit === "day") {
      const d = addDays(today, -n);
      return range(d, addDays(d, 1), zone, mode);
    }
    if (unit === "week") {
      const s = addDays(weekStart(today), -7 * n);
      return range(s, addDays(s, 7), zone, mode);
    }
    return range({ y: today.y, m: today.m - n, d: 1 }, { y: today.y, m: today.m - n + 1, d: 1 }, zone, mode);
  }

  if ((m = new RegExp(`\\b(?:in|during|on) (${MONTHS.join("|")})(?: (\\d{4}))?\\b`).exec(q))) {
    const month = MONTHS.indexOf(m[1] ?? "") + 1;
    const year = m[2] ? Number(m[2]) : month <= today.m ? today.y : today.y - 1;
    return range({ y: year, m: month, d: 1 }, { y: year, m: month + 1, d: 1 }, zone, mode);
  }

  if ((m = /\b(?:in|during) ((?:19|20)\d{2})\b/.exec(q))) {
    const year = Number(m[1]);
    return range({ y: year, m: 1, d: 1 }, { y: year + 1, m: 1, d: 1 }, zone, mode);
  }
  return null;
}

const SESSION_WINDOW_MS = 4 * 3_600_000;

export function defaultSessionId(subject: string, now: Date): string {
  const start = Math.floor(now.getTime() / SESSION_WINDOW_MS) * SESSION_WINDOW_MS;
  return `${subject}:${new Date(start).toISOString()}`;
}

/** `YYYY-MM-DD` of `at` in `tz`. */
export function ymd(at: Date | string, tz: string): string {
  const w = wallDate(new Date(at), tz);
  return `${w.y}-${String(w.m).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
}

/**
 * A date a model or a person wrote, as ISO 8601 UTC. A bare `YYYY-MM-DD` means through the
 * end of that day in the subject's timezone ("until 2026-10-20" includes the 20th), and
 * `YYYY-MM-DD HH:MM` is that time there. Returns null when it is not a date.
 */
export function resolveDate(value: string, tz: string): string | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (day) return startOfDay({ y: Number(day[1]), m: Number(day[2]), d: Number(day[3]) + 1 }, tz).toISOString();
  const at = /^(\d{4})-(\d{2})-(\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (at)
    return atLocalTime({ y: Number(at[1]), m: Number(at[2]), d: Number(at[3]) }, `${at[4]}:${at[5]}`, tz).toISOString();
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Whether a due date is a day with no time: `resolveDate` stores one as the local midnight that ends it. */
export function isDateOnly(due: string, tz: string): boolean {
  const d = new Date(due);
  return startOfDay(wallDate(d, tz), tz).getTime() === d.getTime();
}

/** `resolveDate` for when something is due. "00:00" is kept a millisecond later, as midnight itself means a day. */
export function resolveDue(value: string, tz: string): string | null {
  const at = resolveDate(value, tz);
  if (!at || /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) || !isDateOnly(at, tz)) return at;
  return new Date(Date.parse(at) + 1).toISOString();
}

/** The last day an end instant covers: an expiry at local midnight belongs to the day before. */
export function throughDay(end: string, tz: string): string {
  return ymd(new Date(Date.parse(end) - 1), tz);
}

/** `YYYY-MM-DD HH:MM Ddd` in `tz`: when a message was said, as the reviewer reads it (§3.5). */
export function localStamp(at: Date | string, tz: string): string {
  const d = new Date(at);
  const zone = validTimezone(tz);
  const time = dateFormatter("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(
    d,
  );
  const weekday = dateFormatter("en-US", { timeZone: zone, weekday: "short" }).format(d);
  return `${ymd(d, zone)} ${time} ${weekday}`;
}

/**
 * The next local date on or after today in `tz` that falls on `recursOn` (MM-DD), and how
 * many days away it is. February 29 falls on February 28 in other years.
 */
export function nextOccurrence(recursOn: string, now: Date, tz: string): { date: string; days: number } {
  const today = wallDate(now, tz);
  const [m, d] = recursOn.split("-").map(Number) as [number, number];
  const on = (y: number): Wall => ({ y, m, d: m === 2 && d === 29 && !leap(y) ? 28 : d });
  let next = on(today.y);
  if (Date.UTC(next.y, next.m - 1, next.d) < Date.UTC(today.y, today.m - 1, today.d)) next = on(today.y + 1);
  const days = Math.round((Date.UTC(next.y, next.m - 1, next.d) - Date.UTC(today.y, today.m - 1, today.d)) / DAY_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return { date: `${next.y}-${pad(next.m)}-${pad(next.d)}`, days };
}

function leap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

/** The instant `HH:MM` falls on local day `w` in `tz` (days may overflow; DST days settle on the wall clock). */
export function atLocalTime(w: Wall, time: string, tz: string): Date {
  const [h, min] = time.split(":").map(Number) as [number, number];
  const at = new Date(startOfDay(w, tz).getTime() + (h * 60 + min) * 60_000);
  const drift = wallMinutes(at, tz) - (h * 60 + min);
  return drift ? new Date(at.getTime() - drift * 60_000) : at;
}

/** Minutes after local midnight at `at` in `tz`. */
export function wallMinutes(at: Date, tz: string): number {
  const t = dateFormatter("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  const [h, m] = t.split(":").map(Number) as [number, number];
  return (h % 24) * 60 + m;
}

/** `HH:MM` for minutes after midnight. */
export function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

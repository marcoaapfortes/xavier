export const JOB_KINDS = ["watch", "routine", "reminder", "promise", "occasion"] as const;
/**
 * `watch`: something the user is waiting on. `routine`: work done on every run. `reminder`:
 * the user's commitment, with follow-ups. `promise`: the agent's own commitment (I22).
 * `occasion`: a celebrated date (§3.9.5). The last two are started by the entry itself.
 */
export type JobKind = (typeof JOB_KINDS)[number];

/** Why a job ended (I20). If Xavier ever spoke about a job, the user is told when it stops. */
export const STOP_REASONS = [
  "resolved",
  "ignored",
  "user_stopped",
  "handled",
  "owner_ended",
  "superseded",
  "expired",
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** When a job runs. Times are `HH:MM` in the subject's timezone. */
export type Schedule =
  /** 1 h, 4 h, 12 h, then daily: the default for waits. */
  | { type: "backoff" }
  | { type: "interval"; hours: number }
  | { type: "daily"; at: string }
  | { type: "weekly"; day: Weekday; at: string }
  /** Day 29–31 falls on the month's last day in shorter months. */
  | { type: "monthly"; day: number; at: string }
  | { type: "once"; at: string }
  /** The entry's `due_at`: a reminder or a promise. */
  | { type: "due" }
  /** A few days before the entry's `recurs_on`: an occasion. */
  | { type: "yearly" };

/** For agents with matching tools, and for probes (§3.7). `event` is an app event type that can wake it. */
export interface Hint {
  tool: string;
  query?: string;
  event?: string;
}

export interface Job {
  /** The entry the job serves. */
  id: string;
  user: string;
  kind: JobKind;
  /** The entry's text: what the user is waiting on, or what the job is for. */
  text: string;
  /** The exact instruction every wake run receives, stored once (§3.7). */
  body: string;
  schedule: Schedule;
  origin: "explicit" | "implicit";
  category: string;
  hint: Hint | null;
  ownerId: string | null;
  deliverTo: string | null;
  /** After this, the news is worthless. The one thing that can make a result time-critical (I19). */
  deadlineAt: string | null;
  expiresAt: string | null;
  /** A reminder's or promise's due time. A date with no time is the midnight that ends it; it runs at `nextCheckAt`. */
  dueAt: string | null;
  onExpire: "ask" | "silent";
  maxFollowups: number;
  nextCheckAt: string | null;
  checks: number;
  watermark: string | null;
  lastResult: string | null;
  /** Messages delivered for this job. */
  alertsSent: number;
  /** Set until the job is rescheduled. A date with no time is the midnight that ends it, like `dueAt`. */
  snoozedUntil: string | null;
  stopReason: StopReason | null;
  stoppedAt: string | null;
  createdAt: string;
}

export interface NewJob {
  /** Default `watch`. */
  kind?: "watch" | "routine" | "reminder";
  /** What the user is waiting on, or what the routine or reminder is for. */
  text: string;
  /** What a wake run does; defaults to the text. */
  body?: string;
  /** A `Schedule`, or "every 2h", "daily 09:00", "weekly monday 09:00", "monthly 1 09:00". */
  schedule?: Schedule | string;
  /** A reminder's date: `YYYY-MM-DD` (09:00 that day) or an ISO time. */
  at?: string;
  hint?: Hint;
  /** Default `explicit`: the user asked. */
  origin?: "explicit" | "implicit";
  category?: string;
  /** The goal, commitment or state the job serves; it ends with it. */
  owner?: string;
  deliverTo?: string;
  deadlineAt?: string;
  /** `YYYY-MM-DD` or ISO. Watches default to 14 days. */
  expiresAt?: string;
  onExpire?: "ask" | "silent";
  maxFollowups?: number;
}

/** Watches end after two weeks unless the user says otherwise (§3.7). */
export const WATCH_DAYS = 14;
export const DEFAULT_MAX_FOLLOWUPS = 2;
/** No job ever has an unlimited budget; stakes may raise it to this (§3.7). */
export const MAX_FOLLOWUPS = 5;
/** Backoff steps, in hours; the last one repeats. */
export const BACKOFF_HOURS = [1, 4, 12, 24];
/** Follow-ups come further apart each time, in days; the last one repeats. */
export const FOLLOWUP_DAYS = [1, 3];
/** An occasion's note comes this many days ahead, at `OCCASION_AT`. */
export const OCCASION_LEAD_DAYS = 3;

export const JOB_SELECT = `w.entry_id, w.subject, w.kind, w.schedule, w.body, w.origin, w.category, w.hint_json, w.owner_id,
  w.deliver_to, w.deadline_at, w.on_expire, w.max_followups, w.next_check_at, w.checks, w.backoff, w.watermark,
  w.last_result, w.alerts_sent, w.snoozed_until, w.stop_reason, w.stopped_at, w.created_at, w.pushed_at, w.push_json,
  w.checked_at, w.fired_at, w.engaged_at, e.content AS e_content, e.expires_at AS e_expires_at, e.due_at AS e_due_at,
  e.recurs_on AS e_recurs_on`;

export interface JobRow extends Job {
  backoff: number;
  pushedAt: string | null;
  push: Record<string, unknown> | null;
  checkedAt: string | null;
  firedAt: string | null;
  engagedAt: string | null;
  /** An occasion's `MM-DD`. */
  recursOn: string | null;
}

function colString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

export function rowToJob(r: Record<string, unknown>): JobRow {
  const s = (k: string) => colString(r[k]);
  const text = s("e_content") ?? "";
  const hintJson = s("hint_json");
  const pushJson = s("push_json");
  return {
    id: s("entry_id") ?? "",
    user: s("subject") ?? "",
    kind: (s("kind") ?? "watch") as JobKind,
    text,
    body: s("body") ?? text,
    schedule: parseStored(s("schedule")),
    origin: s("origin") === "implicit" ? "implicit" : "explicit",
    category: s("category") ?? s("kind") ?? "watch",
    hint: hintJson ? (JSON.parse(hintJson) as Hint) : null,
    ownerId: s("owner_id"),
    deliverTo: s("deliver_to"),
    deadlineAt: s("deadline_at"),
    expiresAt: s("e_expires_at"),
    dueAt: s("e_due_at"),
    onExpire: s("on_expire") === "ask" ? "ask" : "silent",
    maxFollowups: r.max_followups == null ? DEFAULT_MAX_FOLLOWUPS : Number(r.max_followups),
    nextCheckAt: s("next_check_at"),
    checks: Number(r.checks ?? 0),
    backoff: Number(r.backoff ?? 0),
    watermark: s("watermark"),
    lastResult: s("last_result"),
    alertsSent: Number(r.alerts_sent ?? 0),
    snoozedUntil: s("snoozed_until"),
    stopReason: s("stop_reason") as StopReason | null,
    stoppedAt: s("stopped_at"),
    createdAt: s("created_at") ?? "",
    pushedAt: s("pushed_at"),
    push: pushJson ? (JSON.parse(pushJson) as Record<string, unknown>) : null,
    checkedAt: s("checked_at"),
    firedAt: s("fired_at"),
    engagedAt: s("engaged_at"),
    recursOn: s("e_recurs_on"),
  };
}

/** The public shape: the operational extras stay inside. */
export function publicJob(j: JobRow): Job {
  return {
    id: j.id,
    user: j.user,
    kind: j.kind,
    text: j.text,
    body: j.body,
    schedule: j.schedule,
    origin: j.origin,
    category: j.category,
    hint: j.hint,
    ownerId: j.ownerId,
    deliverTo: j.deliverTo,
    deadlineAt: j.deadlineAt,
    expiresAt: j.expiresAt,
    dueAt: j.dueAt,
    onExpire: j.onExpire,
    maxFollowups: j.maxFollowups,
    nextCheckAt: j.nextCheckAt,
    checks: j.checks,
    watermark: j.watermark,
    lastResult: j.lastResult,
    alertsSent: j.alertsSent,
    snoozedUntil: j.snoozedUntil,
    stopReason: j.stopReason,
    stoppedAt: j.stoppedAt,
    createdAt: j.createdAt,
  };
}

function parseStored(text: string | null): Schedule {
  if (!text) return { type: "backoff" };
  try {
    return JSON.parse(text) as Schedule;
  } catch {
    return { type: "backoff" };
  }
}

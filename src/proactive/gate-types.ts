import type { Stmt } from "../storage/driver.js";
import type { JobRow } from "./jobs.js";
import type { Runtime } from "../core/runtime.js";
import type { Sessions } from "../agent/sessions.js";

export type NotificationKind = "alert" | "followup" | "expiry" | "digest" | "break";

/**
 * `pending`: waiting for its time. `delivered`: handed to `onNotify`. `digested`: delivered
 * inside a digest. `merged`: the same
 * event was already raised. `suppressed`: blocked by the proactivity setting or a rule.
 */
export type NotificationStatus = "pending" | "delivered" | "digested" | "merged" | "suppressed";

/** A choice the user can tap. Nothing runs until they pick it; the app runs it as a user request (§3.7). */
export interface Action {
  label: string;
  payload?: unknown;
}

export interface Notification {
  id: string;
  user: string;
  kind: NotificationKind;
  status: NotificationStatus;
  /** Why it was suppressed, deferred or merged; for a delivered one, why it was sent. */
  reason: string | null;
  message: string;
  summary: string | null;
  actions: Action[];
  eventKey: string | null;
  /** Where to deliver: the session or channel the job was created from. */
  deliverTo: string | null;
  /** Skipped delivery hours and availability because deferring would miss the job's deadline (I19). */
  critical: boolean;
  deliverAt: string | null;
  deliveredAt: string | null;
  /** The job it is about; null for a digest. */
  jobId: string | null;
  /** For a digest: what it bundles. */
  items?: { id: string; jobId: string | null; message: string }[];
  digestId: string | null;
  mergedInto: string | null;
  /** The assistant message it was logged as, so a reply continues the conversation. */
  messageId: string | null;
  createdAt: string;
}

/**
 * What `onNotify` may return. The default records the text as an assistant message so a
 * reply continues the conversation (§3.7). `spoken: false` means the host handed a brief
 * to an agent and nobody was spoken to, so nothing is logged.
 */
export interface NotifyResult {
  spoken?: boolean;
}

export type NotificationHandler =
  | ((n: Notification) => Promise<NotifyResult | undefined> | NotifyResult | undefined)
  | ((n: Notification) => Promise<void> | void);
export type Availability = (subject: string) => Promise<{ busyUntil?: string | Date | null } | null | undefined>;

export interface Window {
  from: number;
  to: number;
}

export interface Submission {
  kind: NotificationKind;
  message: string;
  summary?: string | null;
  actions?: Action[];
  eventKey?: string | null;
}

/**
 * What the gate needs from a job. A real job arrives as its `JobRow`; a habit break (§3.8)
 * has no `watch_state` row at all — the habit is the state — so it arrives as this shape,
 * with `kind: "break"`.
 */
export type JobShape = Pick<
  JobRow,
  | "id"
  | "user"
  | "text"
  | "body"
  | "category"
  | "hint"
  | "origin"
  | "deliverTo"
  | "deadlineAt"
  | "dueAt"
  | "snoozedUntil"
> & { kind: JobRow["kind"] | "break" };

export interface Decision {
  status: "pending" | "merged" | "suppressed";
  id: string;
  reason: string;
  deliverAt: string | null;
  critical: boolean;
  /** For a merge: the notification already raising the same event. */
  mergedInto?: string;
  /** Statements to commit with the job's update, in one batch. */
  stmts: Stmt[];
}

export interface DeliveryDeps {
  rt: Runtime;
  sessions: Sessions;
  handler: NotificationHandler | null;
  /** Delivers only this user's notifications; the rest stay pending for their own app. */
  user?: string | null;
  /** Leaves other apps' conversations alone for a while; see `standInSql`. */
  standIn?: boolean;
}

export interface PendingNotification {
  deliverTo: string | null;
  id: string;
  user: string;
  jobId: string | null;
  kind: NotificationKind;
  message: string;
  summary: string | null;
  critical: boolean;
  createdAt: string;
  origin: string;
  jobKind: string;
  deadline: string | null;
  rate: number;
}

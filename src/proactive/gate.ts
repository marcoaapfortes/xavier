import { checkRules } from "../agent/rules.js";
import type { Runtime } from "../core/runtime.js";
import { startOfDay, wallDate } from "../core/time.js";
import { newId } from "../core/util.js";
import { userRules } from "../recall/instructions.js";
import { subjectTimezone } from "../recall/recall.js";
import type { Stmt } from "../storage/driver.js";
import { busyUntil, deliveryWindow, onTime, nextAllowed } from "./gate-rules.js";
import type { Decision, JobShape, NotificationStatus, Submission } from "./gate-types.js";

export { STOP_WORDS, jobWords, keywords, overlap, checkRules } from "../agent/rules.js";
export {
  type Action,
  type Availability,
  type Decision,
  type JobShape,
  type Notification,
  type NotificationKind,
  type NotificationStatus,
  type NotificationHandler,
  type NotifyResult,
  type Submission,
} from "./gate-types.js";
export { alreadyKnown, implicitAllowed } from "./gate-rules.js";
export { deliverDue } from "./gate-deliver.js";
export { listNotifications, readNotification } from "./gate-read.js";

/**
 * Gate steps 1–3 and the deadline check (§3.7). Returns what to write; the caller commits
 * it with the job's own state in one batch. Delivery happens later in `deliverDue`.
 */
export async function submit(rt: Runtime, job: JobShape, s: Submission): Promise<Decision> {
  const { ctx } = rt;
  const now = ctx.now();
  const id = newId("n", now);
  const row = (
    status: NotificationStatus,
    reason: string,
    deliverAt: string | null,
    critical: boolean,
    mergedInto: string | null,
  ): Stmt => ({
    sql: `INSERT INTO notifications (id, ns, subject, entry_id, kind, status, reason, message, summary, actions_json, event_key,
            deliver_to, critical, deliver_at, merged_into, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      id,
      ctx.ns,
      job.user,
      job.id,
      s.kind,
      status,
      reason,
      s.message,
      s.summary ?? null,
      s.actions?.length ? JSON.stringify(s.actions) : null,
      s.eventKey ?? null,
      job.deliverTo,
      critical ? 1 : 0,
      deliverAt,
      mergedInto,
      now.toISOString(),
    ],
  });
  const suppressed = (reason: string): Decision => ({
    status: "suppressed",
    id,
    reason,
    deliverAt: null,
    critical: false,
    stmts: [row("suppressed", reason, null, false, null)],
  });

  const mode = rt.opts.proactive;
  if (mode === "off") return suppressed('proactive is "off"');
  if (mode === "explicit-only" && job.origin === "implicit")
    return suppressed('proactive is "explicit-only" and this job is implicit');
  if (job.kind === "occasion") {
    const { rows } = await ctx.db.execute("SELECT occasion_tone FROM entries WHERE ns = ? AND id = ?", [
      ctx.ns,
      job.id,
    ]);
    if (rows[0]?.occasion_tone !== "celebrate") return suppressed("the date is not one to celebrate");
  }
  const rules = checkRules(await userRules(rt, job.user), job);
  if (rules.blockedBy) return suppressed(`the user's rule [${rules.blockedBy.id}]: ${rules.blockedBy.content}`);

  if (s.eventKey) {
    const { rows } = await ctx.db.execute(
      `SELECT id FROM notifications WHERE ns = ? AND subject = ? AND event_key = ? AND status IN ('pending', 'delivered', 'digested')
        ORDER BY created_at LIMIT 1`,
      [ctx.ns, job.user, s.eventKey],
    );
    if (rows[0]) {
      const into = String(rows[0].id);
      const reason = `already raised as ${into}`;
      return {
        status: "merged",
        id,
        reason,
        deliverAt: null,
        critical: false,
        mergedInto: into,
        stmts: [row("merged", reason, null, false, into)],
      };
    }
  }

  const tz = await subjectTimezone(ctx, job.user);
  const window = await deliveryWindow(rt, job.user, tz);
  let deferTo = nextAllowed(now, window, tz);
  const busy = await busyUntil(rt, job.user);
  if (busy && busy > deferTo) deferTo = nextAllowed(busy, window, tz);
  const atHour = !rules.noCritical && onTime(job, now, tz) === "hour";
  let critical = false;
  if (
    !atHour &&
    job.deadlineAt &&
    deferTo.getTime() > Date.parse(job.deadlineAt) &&
    Date.parse(job.deadlineAt) > now.getTime() &&
    !rules.noCritical
  ) {
    const dayStart = startOfDay(wallDate(now, tz), tz).toISOString();
    const { rows } = await ctx.db.execute(
      "SELECT COUNT(*) AS n FROM notifications WHERE ns = ? AND subject = ? AND critical = 1 AND status = 'delivered' AND delivered_at >= ?",
      [ctx.ns, job.user, dayStart],
    );
    critical = Number(rows[0]?.n ?? 0) < rt.opts.notifications.criticalPerDay;
  }
  const deliverAt = critical || atHour ? now : deferTo;
  const reason = critical
    ? `time-critical: the deadline ${job.deadlineAt} comes before ${deferTo.toISOString()}`
    : deliverAt.getTime() > now.getTime()
      ? `deferred to ${deliverAt.toISOString()} (${busy ? "busy" : "outside delivery hours"})`
      : "allowed";
  return {
    status: "pending",
    id,
    reason,
    deliverAt: deliverAt.toISOString(),
    critical,
    stmts: [row("pending", reason, deliverAt.toISOString(), critical, null)],
  };
}

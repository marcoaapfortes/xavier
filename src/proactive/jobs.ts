import type { Stmt } from "../storage/driver.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import { subjectTimezone, subjectTimezones } from "../recall/recall.js";
import type { Runtime } from "../core/runtime.js";
import { resolveDate, resolveDue } from "../core/time.js";
import type { Actor, Entry, NewEntry } from "../core/types.js";
import { dueTime, firstRun, parseSchedule } from "./jobs-schedule.js";
import {
  DEFAULT_MAX_FOLLOWUPS,
  JOB_SELECT,
  MAX_FOLLOWUPS,
  STOP_REASONS,
  WATCH_DAYS,
  publicJob,
  rowToJob,
  type Job,
  type JobRow,
  type NewJob,
  type Schedule,
  type StopReason,
} from "./jobs-types.js";

export {
  BACKOFF_HOURS,
  FOLLOWUP_DAYS,
  JOB_KINDS,
  JOB_SELECT,
  MAX_FOLLOWUPS,
  STOP_REASONS,
  WATCH_DAYS,
  publicJob,
  rowToJob,
  type Hint,
  type Job,
  type JobKind,
  type JobRow,
  type NewJob,
  type Schedule,
  type StopReason,
} from "./jobs-types.js";
export { dueTime, nextScheduled, occasionTime, parseSchedule } from "./jobs-schedule.js";

const OWNER_KINDS = ["goal", "commitment", "state"];
const DAY_MS = 86_400_000;
const CATEGORY = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export async function getJob(rt: Runtime, id: string): Promise<JobRow | null> {
  const { rows } = await rt.ctx.db.execute(
    `SELECT ${JOB_SELECT} FROM watch_state w JOIN entries e ON e.ns = w.ns AND e.id = w.entry_id WHERE w.ns = ? AND w.entry_id = ?`,
    [rt.ctx.ns, id],
  );
  return rows[0] ? rowToJob(rows[0]) : null;
}

export async function listJobs(rt: Runtime, subject: string, opts: { all?: boolean } = {}): Promise<Job[]> {
  const { rows } = await rt.ctx.db.execute(
    `SELECT ${JOB_SELECT} FROM watch_state w JOIN entries e ON e.ns = w.ns AND e.id = w.entry_id
      WHERE w.ns = ? AND w.subject = ? ${opts.all ? "" : "AND w.stop_reason IS NULL"}
      ORDER BY w.stop_reason IS NOT NULL, coalesce(w.next_check_at, '9999'), w.created_at`,
    [rt.ctx.ns, subject],
  );
  return rows.map((r) => publicJob(rowToJob(r)));
}

/**
 * Creates a job: its entry and its state row in one batch. Throws `ValidationError` for a
 * bad job, and when the subject already has `maxActiveWatches` (an explicit watch first
 * ends the oldest implicit one instead; §3.7).
 */
export async function createJob(
  rt: Runtime,
  subject: string,
  job: NewJob,
  actor: Actor,
  originMsgIds: string[] = [],
): Promise<Job> {
  const { ctx } = rt;
  const now = ctx.now();
  const tz = await subjectTimezone(ctx, subject);
  const kind = job.kind ?? "watch";
  const origin = job.origin ?? "explicit";
  const issues: string[] = [];
  if (!subject) issues.push("user is required");
  if (!["watch", "routine", "reminder"].includes(kind)) issues.push("kind must be watch, routine or reminder");
  if (typeof job.text !== "string" || !job.text.trim()) issues.push("text is empty");
  if (!["explicit", "implicit"].includes(origin)) issues.push("origin must be explicit or implicit");
  if (job.category !== undefined && !CATEGORY.test(job.category))
    issues.push("category must be a lowercase slug, like email or travel");
  if (job.hint !== undefined && (typeof job.hint.tool !== "string" || !job.hint.tool.trim()))
    issues.push("hint needs a tool");
  if (job.onExpire !== undefined && !["ask", "silent"].includes(job.onExpire))
    issues.push("onExpire must be ask or silent");
  const maxFollowups = job.maxFollowups ?? DEFAULT_MAX_FOLLOWUPS;
  if (!Number.isInteger(maxFollowups) || maxFollowups < 0 || maxFollowups > MAX_FOLLOWUPS) {
    issues.push(`maxFollowups must be a whole number from 0 to ${MAX_FOLLOWUPS}`);
  }
  const date = (v: string | undefined, label: string): string | undefined => {
    if (v === undefined) return undefined;
    const iso = resolveDate(v, tz);
    if (!iso) issues.push(`${label} is not a date`);
    return iso ?? undefined;
  };
  const deadlineAt = date(job.deadlineAt, "deadlineAt");
  let expiresAt = date(job.expiresAt, "expiresAt");
  let schedule: Schedule;
  try {
    schedule =
      kind === "reminder"
        ? { type: "due" }
        : job.schedule === undefined
          ? { type: "backoff" }
          : parseSchedule(job.schedule);
    if (kind === "routine" && job.schedule === undefined) issues.push("a routine needs a schedule");
    if (kind !== "reminder" && (schedule.type === "due" || schedule.type === "yearly"))
      issues.push(`${schedule.type} schedules are for reminders and dates`);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    issues.push(...err.issues);
    schedule = { type: "backoff" };
  }
  let dueAt: string | undefined;
  if (kind === "reminder") {
    if (!job.at) issues.push("a reminder needs at: when to remind");
    else {
      dueAt = resolveDue(job.at, tz) ?? undefined;
      if (!dueAt) issues.push("at is not a time; use YYYY-MM-DD or YYYY-MM-DD HH:MM");
    }
  }
  let owner: Entry | null = null;
  if (job.owner !== undefined) {
    const { rows } = await ctx.db.execute(`SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.id = ?`, [
      ctx.ns,
      job.owner,
    ]);
    owner = rows[0] ? rowToEntry(rows[0]) : null;
    if (owner?.user !== subject) issues.push(`no entry ${job.owner} for this subject`);
    else if (owner.status !== "active" || ["done", "dropped"].includes(owner.loopState ?? ""))
      issues.push(`${job.owner} has already ended`);
    else if (!OWNER_KINDS.includes(owner.kind))
      issues.push(`an owner is a goal, commitment or state, not a ${owner.kind}`);
  }
  if (kind === "watch" && !expiresAt) expiresAt = new Date(now.getTime() + WATCH_DAYS * DAY_MS).toISOString();
  if (origin === "implicit" && !owner && !expiresAt)
    expiresAt = new Date(now.getTime() + WATCH_DAYS * DAY_MS).toISOString();
  if (expiresAt && Date.parse(expiresAt) <= now.getTime()) issues.push("expiresAt is in the past");
  if (issues.length) throw new ValidationError(issues);

  const stmts: Stmt[] = [];
  if (kind === "watch") stmts.push(...(await makeRoom(rt, subject, origin, now)));

  const input: NewEntry = {
    path: `peers/${subject}.md`,
    user: subject,
    content: job.text.trim(),
    kind: kind === "reminder" ? "commitment" : kind,
    basis: "explicit",
    observedAt: now.toISOString(),
    originMsgIds,
  };
  if (expiresAt) input.expiresAt = expiresAt;
  if (kind === "reminder") {
    input.loopState = "open";
    input.ownerParty = "user";
    if (dueAt) input.dueAt = dueAt;
  }
  const category = job.category ?? job.hint?.tool.split(".")[0]?.toLowerCase() ?? kind;
  const body = job.body?.trim();
  const entry = await rt.store.add(input, actor, {
    extra: (e) => [
      ...stmts,
      {
        sql: `INSERT INTO watch_state (ns, entry_id, subject, kind, origin, category, schedule, body, hint_json, owner_id,
                deliver_to, deadline_at, on_expire, max_followups, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          ctx.ns,
          e.id,
          subject,
          kind,
          origin,
          CATEGORY.test(category) ? category : kind,
          JSON.stringify(schedule),
          body && body.length > 0 ? body : job.text.trim(),
          job.hint ? JSON.stringify(job.hint) : null,
          owner?.id ?? null,
          job.deliverTo ?? null,
          deadlineAt ?? null,
          job.onExpire ?? (origin === "explicit" && kind === "watch" ? "ask" : "silent"),
          maxFollowups,
          now.toISOString(),
        ],
      },
    ],
  });
  await planJobs(rt, { ids: [entry.id] });
  return requireJob(rt, entry.id);
}

async function makeRoom(rt: Runtime, subject: string, origin: "explicit" | "implicit", now: Date): Promise<Stmt[]> {
  const { ctx } = rt;
  const cap = rt.opts.notifications.maxActiveWatches;
  const { rows } = await ctx.db.execute(
    `SELECT entry_id, origin FROM watch_state WHERE ns = ? AND subject = ? AND kind = 'watch' AND stop_reason IS NULL ORDER BY created_at`,
    [ctx.ns, subject],
  );
  if (rows.length < cap) return [];
  const oldest = rows.find((r) => r.origin === "implicit");
  if (origin === "implicit" || !oldest)
    throw new ValidationError([`already watching ${rows.length} things for this user, the most allowed`]);
  return [stopStmt(rt, String(oldest.entry_id), "superseded", now.toISOString())];
}

export function stopStmt(rt: Runtime, id: string, reason: StopReason, at: string): Stmt {
  return {
    sql: `UPDATE watch_state SET stop_reason = ?, stopped_at = ?, next_check_at = NULL, lease_until = NULL, lease_owner = NULL
           WHERE ns = ? AND entry_id = ? AND stop_reason IS NULL`,
    params: [reason, at, rt.ctx.ns, id],
  };
}

/** Ends a job: the user said stop (§3.7). Its entry stays; a stopped watch leaves the peer card. */
export async function cancelJob(rt: Runtime, id: string, reason: StopReason = "user_stopped"): Promise<Job> {
  if (!STOP_REASONS.includes(reason)) throw new ValidationError([`unknown stop reason: ${reason}`]);
  const job = await getJob(rt, id);
  if (!job) throw new NotFoundError(`job ${id}`);
  if (!job.stopReason) {
    const stop = stopStmt(rt, id, reason, rt.ctx.now().toISOString());
    await rt.ctx.db.execute(stop.sql, stop.params);
  }
  return requireJob(rt, id);
}

/** "Remind me next week": reschedules without using the follow-up budget (§3.7). */
export async function snoozeJob(rt: Runtime, id: string, until: string): Promise<Job> {
  const job = await getJob(rt, id);
  if (!job) throw new NotFoundError(`job ${id}`);
  if (job.stopReason) throw new ValidationError([`job ${id} has ended (${job.stopReason})`]);
  const tz = await subjectTimezone(rt.ctx, job.user);
  const at = typeof until === "string" ? resolveDue(until, tz) : null;
  if (!at) throw new ValidationError(["until is not a date"]);
  if (Date.parse(dueTime(at, tz)) <= rt.ctx.now().getTime()) throw new ValidationError(["until is in the past"]);
  await rt.ctx.db.execute(
    "UPDATE watch_state SET next_check_at = ?, snoozed_until = ?, engaged_at = NULL WHERE ns = ? AND entry_id = ? AND stop_reason IS NULL",
    [dueTime(at, tz), at, rt.ctx.ns, id],
  );
  return requireJob(rt, id);
}

async function requireJob(rt: Runtime, id: string): Promise<Job> {
  const row = await getJob(rt, id);
  if (!row) throw new NotFoundError(`job ${id}`);
  return publicJob(row);
}

/**
 * Gives every unscheduled running job its first `next_check_at`. Jobs started by an entry
 * (a promise, an occasion) and rescheduled ones arrive here with none.
 */
export async function planJobs(rt: Runtime, opts: { ids?: string[]; limit?: number } = {}): Promise<void> {
  const { ctx } = rt;
  const now = ctx.now();
  const { rows } = await ctx.db.execute(
    `SELECT ${JOB_SELECT} FROM watch_state w JOIN entries e ON e.ns = w.ns AND e.id = w.entry_id
      WHERE w.ns = ? AND w.stop_reason IS NULL AND w.next_check_at IS NULL
        ${opts.ids ? "AND w.entry_id IN (SELECT value FROM json_each(?))" : ""}
      LIMIT ?`,
    [ctx.ns, ...(opts.ids ? [JSON.stringify(opts.ids)] : []), opts.limit ?? 500],
  );
  if (!rows.length) return;
  const jobs = rows.map(rowToJob);
  const zones = await subjectTimezones(
    ctx,
    jobs.map((j) => j.user),
  );
  const at = now.toISOString();
  const stmts: Stmt[] = jobs.map((job) => {
    const next = firstRun(job, now, zones.get(job.user) ?? "UTC");
    return next
      ? {
          sql: `UPDATE watch_state SET next_check_at = ?, snoozed_until = NULL, deliver_to = coalesce(deliver_to,
                  (SELECT m.session_id FROM entries e JOIN messages m ON m.id IN (SELECT value FROM json_each(e.origin_msg_ids))
                    WHERE e.ns = watch_state.ns AND e.id = watch_state.entry_id ORDER BY m.seq DESC LIMIT 1))
                WHERE ns = ? AND entry_id = ? AND stop_reason IS NULL AND next_check_at IS NULL`,
          params: [next, ctx.ns, job.id],
        }
      : stopStmt(rt, job.id, "expired", at);
  });
  await ctx.db.batch(stmts);
}

/** Running jobs for a subject, with their entries: the push matcher's candidates. */
export async function runningJobs(rt: Runtime, subject: string): Promise<JobRow[]> {
  const { rows } = await rt.ctx.db.execute(
    `SELECT ${JOB_SELECT} FROM watch_state w JOIN entries e ON e.ns = w.ns AND e.id = w.entry_id
      WHERE w.ns = ? AND w.subject = ? AND w.stop_reason IS NULL AND e.status = 'active'`,
    [rt.ctx.ns, subject],
  );
  return rows.map(rowToJob);
}

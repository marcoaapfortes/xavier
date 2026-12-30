import { NotFoundError, ValidationError } from "../core/errors.js";
import { isCasConflict } from "../storage/cas.js";
import { deliverDue, type NotificationHandler } from "./gate.js";
import { resolveSubject } from "../storage/subjects.js";
import { getJob, planJobs, publicJob, type Job } from "./jobs.js";
import { logWakeEvent, markNotificationOpened, recordNotificationFeedback } from "./wakeups-events.js";
import { failJob, finishJob, releaseJob } from "./wakeups-finish.js";
import { dueRows, prepareJob } from "./wakeups-prepare.js";
import type {
  ClaimedTask,
  LoggedEvent,
  Probe,
  TaskDueHandler,
  TaskResult,
  TaskRun,
  WakeupDeps,
} from "./wakeups-types.js";

export {
  DEFAULT_WAKES_PER_DAY,
  WAKE_RESULT_SCHEMA,
  WAKE_STATUSES,
  type AppEvent,
  type LoggedEvent,
  type Probe,
  type ProbeResult,
  type TaskDueHandler,
  type ClaimedTask,
  type DueTask,
  type TaskResult,
  type TaskRun,
  type WakeupDeps,
} from "./wakeups-types.js";
export { eventsPastRetention, pruneEvents } from "./wakeups-events.js";

function boundUser(user: string | undefined): string | null {
  if (user !== undefined && !user.trim()) throw new ValidationError(["user is empty"]);
  return user ?? null;
}

export class Wakeups {
  private wakeHandler: TaskDueHandler | null = null;
  private notifyHandler: NotificationHandler | null = null;
  private notifyUser: string | null = null;
  private standIn = false;
  private wakeUser: string | null = null;
  private readonly probes = new Map<string, Probe>();

  constructor(private readonly deps: WakeupDeps) {}

  private get rt() {
    return this.deps.rt;
  }

  onWake(handler: TaskDueHandler, opts: { standIn?: boolean; user?: string } = {}): () => void {
    this.wakeUser = boundUser(opts.user);
    this.wakeHandler = handler;
    this.standIn = opts.standIn ?? false;
    return () => {
      if (this.wakeHandler !== handler) return;
      this.wakeHandler = null;
      this.standIn = false;
      this.wakeUser = null;
    };
  }

  onNotify(handler: NotificationHandler, opts: { user?: string } = {}): () => void {
    this.notifyUser = boundUser(opts.user);
    this.notifyHandler = handler;
    return () => {
      if (this.notifyHandler !== handler) return;
      this.notifyHandler = null;
      this.notifyUser = null;
    };
  }

  registerProbe(tool: string, probe: Probe): () => void {
    if (!tool.trim()) throw new ValidationError(["a probe needs the tool name it checks for"]);
    this.probes.set(tool, probe);
    return () => {
      if (this.probes.get(tool) === probe) this.probes.delete(tool);
    };
  }

  /** One pass, for cron: schedule new jobs, run what is due, then deliver what may go out. */
  async run(opts: { limit?: number } = {}): Promise<TaskRun> {
    const out: TaskRun = { checked: 0, fired: 0, resolved: 0, postponed: 0, delivered: 0 };
    if (this.rt.opts.proactive === "off") return out;
    await planJobs(this.rt);
    for (const job of await dueRows(this.rt, opts.limit ?? 20, this.standIn, this.wakeUser)) {
      const prepared = await prepareJob(this.rt, this.probes, job, out);
      if (!prepared) continue;
      if (!this.wakeHandler) {
        await releaseJob(this.rt, prepared);
        this.rt.emit({
          type: "run",
          role: "wake",
          user: job.user,
          status: "postponed",
          detail: "no onWake handler is registered",
        });
        out.postponed++;
        continue;
      }
      let result: TaskResult;
      try {
        result = await this.wakeHandler(prepared.request);
      } catch (err) {
        this.rt.fail("wake", err);
        await failJob(this.rt, prepared, err instanceof Error ? err.message : String(err));
        out.checked++;
        continue;
      }
      await finishJob(this.rt, prepared, result, out);
    }
    out.delivered = await this.deliver();
    return out;
  }

  /** For apps that run the agent elsewhere (a queue, another worker): lease due jobs and get their requests. */
  async due(opts: { limit?: number } = {}): Promise<ClaimedTask[]> {
    if (this.rt.opts.proactive === "off") return [];
    await planJobs(this.rt);
    const out: ClaimedTask[] = [];
    const tally: TaskRun = { checked: 0, fired: 0, resolved: 0, postponed: 0, delivered: 0 };
    for (const job of await dueRows(this.rt, opts.limit ?? 20, this.standIn)) {
      const prepared = await prepareJob(this.rt, this.probes, job, tally);
      if (prepared) out.push({ ...prepared.request, leaseToken: prepared.owner });
    }
    return out;
  }

  /** Applies a result for a job leased by `due()`. */
  async complete(jobId: string, result: TaskResult, leaseToken: string): Promise<Job> {
    const job = await getJob(this.rt, jobId);
    if (!job) throw new NotFoundError(`job ${jobId}`);
    const { rows } = await this.rt.ctx.db.execute(
      "SELECT lease_owner FROM watch_state WHERE ns = ? AND entry_id = ? AND lease_until >= ?",
      [this.rt.ctx.ns, jobId, this.rt.ctx.now().toISOString()],
    );
    const owner = rows[0]?.lease_owner;
    if (typeof owner !== "string" || !owner || owner !== leaseToken) {
      throw new ValidationError([`job ${jobId} is not being run under this lease`]);
    }
    const tally: TaskRun = { checked: 0, fired: 0, resolved: 0, postponed: 0, delivered: 0 };
    try {
      await finishJob(this.rt, { job, owner }, result, tally);
    } catch (err) {
      if (!isCasConflict(err)) throw err;
      throw new ValidationError([`job ${jobId} lost its lease`]);
    }
    if (!tally.checked) throw new ValidationError([`job ${jobId} lost its lease`]);
    const updated = await getJob(this.rt, jobId);
    if (!updated) throw new NotFoundError(`job ${jobId}`);
    return publicJob(updated);
  }

  /** Delivers what the gate let through and is due, without running jobs. */
  deliver(opts: { limit?: number } = {}): Promise<number> {
    const { rt, standIn, notifyHandler: handler, notifyUser: user } = this;
    return deliverDue({ rt, sessions: this.deps.sessions, handler, user, standIn }, opts);
  }

  /** When something is next due: a job's check or a deferred message. For apps that set a timer. */
  async next(): Promise<Date | null> {
    const { ctx } = this.rt;
    if (this.rt.opts.proactive !== "off") await planJobs(this.rt);
    const [jobs, notes] = await Promise.all(
      [this.wakeUser, this.notifyUser].map(async (user) => (user ? [await resolveSubject(ctx, user)] : [])),
    );
    const { rows } = await ctx.db.execute(
      `SELECT min(t) AS t FROM (
         SELECT min(next_check_at) AS t FROM watch_state
          WHERE ns = ? AND stop_reason IS NULL AND next_check_at IS NOT NULL ${jobs?.length ? "AND subject = ?" : ""}
         UNION ALL SELECT min(deliver_at) FROM notifications
          WHERE ns = ? AND status = 'pending' ${notes?.length ? "AND subject = ?" : ""}) due`,
      [ctx.ns, ...(jobs ?? []), ctx.ns, ...(notes ?? [])],
    );
    const t = rows[0]?.t;
    return typeof t === "string" && t ? new Date(t) : null;
  }

  /**
   * Logs an app event (an email arrived, a payment cleared). A running job it matches runs
   * on the next pass, before scheduled checks: same event type and a shared word, or two
   * shared words (§3.7 push).
   */
  logEvent(subject: string, e: LoggedEvent): Promise<{ id: string; jobIds: string[] }> {
    return logWakeEvent(this.rt, subject, e);
  }

  /** The user opened a message: follow-ups stop, and its category counts as taken up. */
  opened(notificationId: string): Promise<void> {
    return markNotificationOpened(this.rt, notificationId);
  }

  /** "Useful", "not for me", "snooze" or "stop", from the message's buttons (§3.7). */
  feedback(notificationId: string, value: "useful" | "not_for_me" | "snooze" | "stop"): Promise<void> {
    return recordNotificationFeedback(this.rt, notificationId, value);
  }
}

import type { Runtime } from "../core/runtime.js";
import { subjectTimezone } from "../recall/recall.js";
import { CLEAR_GUARDS, isCasConflict } from "../storage/cas.js";
import type { Stmt } from "../storage/driver.js";
import { submit, type Decision, type Submission } from "./gate.js";
import { stopStmt, type JobRow, type StopReason } from "./jobs.js";
import { nextAfterFire, nextAfterNoChange, validateResult } from "./wakeups-prompt.js";
import type { AppEvent, LeasedJob, TaskResult, TaskRun } from "./wakeups-types.js";

const MAX_SUMMARY_CHARS = 300;

export async function finishJob(rt: Runtime, p: LeasedJob, raw: TaskResult, out: TaskRun): Promise<void> {
  const { ctx } = rt;
  const job = p.job;
  const now = ctx.now();
  const at = now.toISOString();
  const tz = await subjectTimezone(ctx, job.user);
  const issues = validateResult(raw);
  if (issues.length) {
    rt.emit({
      type: "rejected",
      role: "reviewer",
      user: job.user,
      issues: issues.map((i) => `wake ${job.id}: ${i}`),
    });
    await failJob(rt, p, issues.join("; "));
    out.checked++;
    return;
  }
  const r = raw;
  const usage = (r.usage?.inputTokens ?? 0) + (r.usage?.outputTokens ?? 0);
  if (usage > 0) await rt.addTokens(usage);
  const summary = (r.summary ?? r.message ?? "").trim().slice(0, MAX_SUMMARY_CHARS) || r.status;
  const watermark = r.watermark ?? job.watermark;
  const stmts: Stmt[] = [];
  let decision: Decision | null = null;
  const speak = async (s: Omit<Submission, "eventKey" | "actions">) => {
    const d = await submit(rt, job, {
      ...s,
      eventKey: r.eventKey ?? (job.push as AppEvent | null)?.id ?? null,
      actions: r.actions ?? [],
    });
    stmts.push(...d.stmts);
    return d;
  };
  const base =
    "checks = checks + 1, checked_at = ?, watermark = ?, last_result = ?, pushed_at = NULL, push_json = NULL, lease_until = NULL, lease_owner = NULL";
  const update = (set: string, params: unknown[]) =>
    stmts.push({
      sql: `UPDATE watch_state SET ${base}${set ? `, ${set}` : ""} WHERE ns = ? AND entry_id = ?`,
      params: [at, watermark, summary, ...params, ctx.ns, job.id],
    });
  let stopReason: StopReason | null = null;
  let markDone = false;

  if (r.status === "resolved" || (r.status === "fired" && job.kind === "promise")) {
    if (r.message?.trim()) decision = await speak({ kind: "alert", message: r.message.trim(), summary });
    stopReason = r.status === "fired" ? "handled" : r.message?.trim() ? "resolved" : "handled";
    markDone = r.status === "resolved" && (job.kind === "promise" || job.kind === "reminder");
    update("", []);
    stmts.push(stopStmt(rt, job.id, stopReason, at));
    out.resolved++;
  } else if (r.status === "fired") {
    const d = await speak({
      kind: job.kind === "reminder" && job.alertsSent > 0 ? "followup" : "alert",
      message: (r.message ?? "").trim(),
      summary,
    });
    decision = d;
    if (d.status === "merged") {
      stopReason = "handled";
      update("", []);
      stmts.push(stopStmt(rt, job.id, stopReason, at));
    } else {
      const next = nextAfterFire(job, now, tz);
      stopReason = scheduleOrStop(rt, job.id, at, stmts, update, next ? { ...next, backoff: 0 } : null, "handled");
    }
    out.fired++;
  } else {
    const next = nextAfterNoChange(job, now, tz);
    stopReason = scheduleOrStop(rt, job.id, at, stmts, update, next, job.kind === "promise" ? "expired" : "handled");
  }
  stmts.push(CLEAR_GUARDS);
  try {
    await ctx.db.batch([leaseGuard(rt, job.id, p.owner), ...stmts]);
  } catch (err) {
    if (!isCasConflict(err)) throw err;
    rt.emit({
      type: "wake",
      user: job.user,
      jobId: job.id,
      kind: job.kind,
      status: "failed",
      detail: "the job changed during the run",
    });
    return;
  }
  out.checked++;
  if (decision) emitDecision(rt, job, decision);
  if (markDone) {
    await rt.store.edit(job.id, { loopState: "done" }, { author: "reviewer", agentId: "wake" }).catch(() => undefined);
  }
  rt.emit({
    type: "wake",
    user: job.user,
    jobId: job.id,
    kind: job.kind,
    status: r.status,
    ...(stopReason ? { detail: `stopped: ${stopReason}` } : {}),
  });
}

export function emitDecision(rt: Runtime, job: JobRow, d: Decision): void {
  if (d.status === "pending") return;
  rt.emit({
    type: "notify",
    user: job.user,
    notificationId: d.id,
    jobIds: [job.id],
    status: d.status,
    reason: d.reason,
    at: rt.ctx.now().toISOString(),
  });
}

export async function failJob(rt: Runtime, p: LeasedJob, why: string): Promise<void> {
  const tz = await subjectTimezone(rt.ctx, p.job.user);
  await advanceJob(rt, p.owner, p.job, tz, { watermark: p.job.watermark, summary: `failed: ${why.slice(0, 200)}` });
  rt.emit({ type: "wake", user: p.job.user, jobId: p.job.id, kind: p.job.kind, status: "failed", detail: why });
}

export async function advanceJob(
  rt: Runtime,
  owner: string,
  job: JobRow,
  tz: string,
  s: { watermark: string | null; summary: string },
): Promise<void> {
  const { ctx } = rt;
  const now = ctx.now();
  const next = nextAfterNoChange(job, now, tz);
  const stmts: Stmt[] = [
    {
      sql: `UPDATE watch_state SET checks = checks + 1, checked_at = ?, watermark = ?, last_result = ?, backoff = ?, next_check_at = ?,
              pushed_at = NULL, push_json = NULL, lease_until = NULL, lease_owner = NULL
            WHERE ns = ? AND entry_id = ? AND lease_owner = ?`,
      params: [
        now.toISOString(),
        next?.watermark ?? s.watermark,
        s.summary,
        next?.backoff ?? job.backoff,
        next?.at ?? null,
        ctx.ns,
        job.id,
        owner,
      ],
    },
  ];
  if (!next) stmts.push(stopStmt(rt, job.id, job.kind === "promise" ? "expired" : "handled", now.toISOString()));
  await ctx.db.batch([leaseGuard(rt, job.id, owner), ...stmts, CLEAR_GUARDS]);
}

export async function releaseJob(rt: Runtime, p: LeasedJob): Promise<void> {
  await rt.ctx.db.execute(
    "UPDATE watch_state SET lease_until = NULL, lease_owner = NULL WHERE ns = ? AND entry_id = ? AND lease_owner = ?",
    [rt.ctx.ns, p.job.id, p.owner],
  );
}

function scheduleOrStop(
  rt: Runtime,
  jobId: string,
  at: string,
  stmts: Stmt[],
  update: (set: string, params: unknown[]) => void,
  next: { at: string; backoff: number; watermark?: string } | null,
  fallbackStop: StopReason,
): StopReason | null {
  if (!next) {
    update("", []);
    stmts.push(stopStmt(rt, jobId, fallbackStop, at));
    return fallbackStop;
  }
  update("backoff = ?, next_check_at = ?", [next.backoff, next.at]);
  if (next.watermark) {
    stmts.push({
      sql: "UPDATE watch_state SET watermark = ? WHERE ns = ? AND entry_id = ?",
      params: [next.watermark, rt.ctx.ns, jobId],
    });
  }
  return null;
}

function leaseGuard(rt: Runtime, id: string, owner: string): Stmt {
  return {
    sql: `INSERT INTO cas_guard (ok) SELECT COUNT(*) FROM (
      SELECT entry_id FROM watch_state WHERE ns = ? AND entry_id = ? AND lease_owner = ?
        AND lease_until >= ? AND stop_reason IS NULL ${rt.ctx.db.dialect === "postgres" ? "FOR UPDATE" : ""}
    ) leased`,
    params: [rt.ctx.ns, id, owner, rt.ctx.now().toISOString()],
  };
}

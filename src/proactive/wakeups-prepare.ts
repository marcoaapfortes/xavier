import { buildBrief } from "../agent/agents.js";
import type { Runtime } from "../core/runtime.js";
import { atLocalTime, wallDate, ymd } from "../core/time.js";
import { newId } from "../core/util.js";
import { userRules } from "../recall/instructions.js";
import { subjectTimezone } from "../recall/recall.js";
import type { Stmt } from "../storage/driver.js";
import { resolveSubject } from "../storage/subjects.js";
import { alreadyKnown, checkRules, submit } from "./gate.js";
import { standInParam, standInSql } from "./gate-rules.js";
import { getJob, JOB_SELECT, publicJob, rowToJob, stopStmt, type JobRow, type StopReason } from "./jobs.js";
import { feedbackStmt } from "./wakeups-events.js";
import { advanceJob, emitDecision } from "./wakeups-finish.js";
import { followupDays, wakePrompt } from "./wakeups-prompt.js";
import {
  DEFAULT_WAKES_PER_DAY,
  type AppEvent,
  type Prepared,
  type Probe,
  type DueTask,
  type TaskRun,
} from "./wakeups-types.js";

const LEASE_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

export async function dueRows(
  rt: Runtime,
  limit: number,
  standIn = false,
  user: string | null = null,
): Promise<JobRow[]> {
  const { ctx } = rt;
  const now = ctx.now().toISOString();
  const only = user ? [await resolveSubject(ctx, user)] : [];
  const wait = standIn ? [standInParam(ctx.now())] : [];
  const { rows } = await ctx.db.execute(
    `SELECT ${JOB_SELECT} FROM watch_state w JOIN entries e ON e.ns = w.ns AND e.id = w.entry_id
      WHERE w.ns = ? AND w.stop_reason IS NULL AND w.next_check_at <= ? AND (w.lease_until IS NULL OR w.lease_until < ?)
        ${rt.opts.proactive === "explicit-only" ? "AND w.origin = 'explicit'" : ""}
        ${user ? "AND w.subject = ?" : ""}
        ${standIn ? standInSql("w", "next_check_at") : ""}
      ORDER BY w.pushed_at IS NULL, w.next_check_at, e.seq LIMIT ?`,
    [ctx.ns, now, now, ...only, ...wait, Math.max(1, Math.min(limit, 200))],
  );
  return rows.map(rowToJob);
}

export async function prepareJob(
  rt: Runtime,
  probes: ReadonlyMap<string, Probe>,
  row: JobRow,
  out: TaskRun,
): Promise<Prepared | null> {
  const { ctx } = rt;
  const now = ctx.now();
  const at = now.toISOString();
  const owner = newId("wake", now);
  const leased = await ctx.db.execute(
    `UPDATE watch_state SET lease_until = ?, lease_owner = ?
      WHERE ns = ? AND entry_id = ? AND stop_reason IS NULL AND (lease_until IS NULL OR lease_until < ?)`,
    [new Date(now.getTime() + LEASE_MS).toISOString(), owner, ctx.ns, row.id, at],
  );
  if (leased.rowsAffected !== 1) return null;
  const job = await getJob(rt, row.id);
  if (!job) return null;
  const tz = await subjectTimezone(ctx, job.user);
  const stop = async (reason: StopReason, why: string, extra: Stmt[] = []) => {
    await ctx.db.batch([
      ...extra,
      { sql: "UPDATE watch_state SET last_result = ? WHERE ns = ? AND entry_id = ?", params: [why, ctx.ns, job.id] },
      stopStmt(rt, job.id, reason, at),
    ]);
    rt.emit({
      type: "wake",
      user: job.user,
      jobId: job.id,
      kind: job.kind,
      status: "stopped",
      detail: `${reason}: ${why}`,
    });
    out.checked++;
    return null;
  };

  if (job.expiresAt && Date.parse(job.expiresAt) <= now.getTime()) {
    let extra: Stmt[] = [];
    if (job.onExpire === "ask") {
      const days = Math.max(1, Math.round((now.getTime() - Date.parse(job.createdAt || at)) / DAY_MS));
      const decision = await submit(rt, job, {
        kind: "expiry",
        message: `I've stopped watching for this: ${job.text} It's been ${days} day${days === 1 ? "" : "s"}. Tell me if you want me to keep going.`,
        summary: `Stopped watching: ${job.text}`,
      });
      extra = decision.stmts;
      emitDecision(rt, job, decision);
    }
    return stop("expired", "past its end date", extra);
  }

  const rules = checkRules(await userRules(rt, job.user), job);
  if (rules.blockedBy) return stop("user_stopped", `the user's rule [${rules.blockedBy.id}]`);

  let followup: DueTask["followup"] = null;
  if (job.kind === "reminder") {
    if (job.firedAt && (await engaged(rt, job))) return stop("handled", "the user engaged");
    const { pending, nextAt } = await pendingFor(rt, job.id);
    if (pending) {
      const later = new Date(
        Math.max(Date.parse(nextAt ?? at), now.getTime()) + followupDays(job.alertsSent) * DAY_MS,
      ).toISOString();
      await reschedule(rt, owner, job.id, later);
      return null;
    }
    if (job.alertsSent > job.maxFollowups) {
      return stop("ignored", "no response after the last follow-up", [feedbackStmt(rt, job.user, job.id, "ignored")]);
    }
    if (job.alertsSent > 0)
      followup = { number: job.alertsSent, of: job.maxFollowups, last: job.alertsSent === job.maxFollowups };
  }

  if (job.kind === "watch" && (await alreadyKnown(rt, job, job.checkedAt ?? job.createdAt))) {
    return stop("handled", "the user already mentioned it");
  }

  let probe: unknown = null;
  const fn = job.hint && !job.push ? probes.get(job.hint.tool) : undefined;
  if (fn) {
    try {
      const r = await fn(publicJob(job));
      if (!r.changed) {
        await advanceJob(rt, owner, job, tz, { watermark: r.watermark ?? job.watermark, summary: "probe: no change" });
        rt.emit({
          type: "wake",
          user: job.user,
          jobId: job.id,
          kind: job.kind,
          status: "probed",
          detail: "no change",
        });
        out.checked++;
        return null;
      }
      probe = r.data ?? { watermark: r.watermark ?? null };
    } catch (err) {
      rt.fail("probe", err);
    }
  }

  const day = ymd(now, tz);
  const wakesKey = `wakes:${ctx.ns}:${job.user}:${day}`;
  const cap = rt.opts.limits.wakes ?? DEFAULT_WAKES_PER_DAY;
  if ((await rt.counter(wakesKey)) >= cap || (await rt.tokensSpent())) {
    const w = wallDate(now, tz);
    const tomorrow = atLocalTime({ ...w, d: w.d + 1 }, rt.opts.notifications.hours.from, tz).toISOString();
    await reschedule(rt, owner, job.id, tomorrow);
    rt.emit({
      type: "wake",
      user: job.user,
      jobId: job.id,
      kind: job.kind,
      status: "postponed",
      detail: "daily wake or token limit reached",
    });
    out.postponed++;
    return null;
  }
  await rt.bump(wakesKey, 1);

  const brief = await buildBrief(rt, job.user, `${job.text}\n${job.body}`);
  const event = job.push ? (job.push as unknown as AppEvent) : null;
  const request: DueTask = {
    job: publicJob(job),
    skill: rt.skill("wake"),
    prompt: wakePrompt(job, { followup, event, probe, brief, tz }),
    brief,
    followup,
    event,
    probe,
  };
  return { job, owner, request };
}

async function reschedule(rt: Runtime, owner: string, id: string, at: string): Promise<void> {
  await rt.ctx.db.execute(
    "UPDATE watch_state SET next_check_at = ?, lease_until = NULL, lease_owner = NULL WHERE ns = ? AND entry_id = ? AND lease_owner = ?",
    [at, rt.ctx.ns, id, owner],
  );
}

async function engaged(rt: Runtime, job: JobRow): Promise<boolean> {
  if (job.engagedAt && job.firedAt && job.engagedAt >= job.firedAt) return true;
  const { rows } = await rt.ctx.db.execute(
    `SELECT 1 AS ok FROM sessions s CROSS JOIN messages m ON m.ns = s.ns AND m.session_id = s.session_id
      WHERE s.ns = ? AND s.subject = ? AND m.role = 'user' AND m.created_at > ? LIMIT 1`,
    [rt.ctx.ns, job.user, job.firedAt],
  );
  return rows.length > 0;
}

async function pendingFor(rt: Runtime, id: string): Promise<{ pending: number; nextAt: string | null }> {
  const { rows } = await rt.ctx.db.execute(
    "SELECT COUNT(*) AS n, max(deliver_at) AS at FROM notifications WHERE ns = ? AND entry_id = ? AND status IN ('pending', 'sending')",
    [rt.ctx.ns, id],
  );
  return { pending: Number(rows[0]?.n ?? 0), nextAt: (rows[0]?.at as string | null) ?? null };
}

import { NotFoundError, ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { newId } from "../core/util.js";
import type { Stmt } from "../storage/driver.js";
import type { StoreContext } from "../storage/entries.js";
import { jobWords, keywords, overlap, readNotification } from "./gate.js";
import { cancelJob, getJob, runningJobs, snoozeJob, stopStmt } from "./jobs.js";
import type { AppEvent, LoggedEvent } from "./wakeups-types.js";

const DAY_MS = 86_400_000;
const MAX_WITNESS_TEXT = 1000;
const MAX_WITNESS_QUOTE = 200;
const MAX_WITNESS_SOURCE = 40;

export async function logWakeEvent(
  rt: Runtime,
  subject: string,
  e: LoggedEvent,
): Promise<{ id: string; jobIds: string[] }> {
  const { ctx } = rt;
  const issues: string[] = [];
  if (!subject) issues.push("user is required");
  if (typeof e.type !== "string" || !e.type.trim()) issues.push("type is required");
  if (e.at !== undefined && Number.isNaN(Date.parse(e.at))) issues.push("at is not a date");
  const witnessed = witnessedFields(e, issues);
  if (issues.length) throw new ValidationError(issues);
  const now = ctx.now();
  const data = witnessed ? mergeWitness(e.data, witnessed) : (e.data ?? null);
  const event: AppEvent = {
    id: e.id ?? newId("ev", now),
    user: subject,
    type: e.type.trim(),
    data,
    at: e.at ? new Date(e.at).toISOString() : now.toISOString(),
  };
  const stmts: Stmt[] = [
    {
      sql: "INSERT INTO events (id, ns, subject, type, data_json, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
      params: [event.id, ctx.ns, subject, event.type, JSON.stringify(event.data), event.at],
    },
  ];
  const words = keywords(`${event.type.replace(/[._]/g, " ")} ${textOf(event.data)}`);
  const jobIds: string[] = [];
  for (const job of await runningJobs(rt, subject)) {
    const shared = overlap(jobWords(job), words);
    if ((job.hint?.event === event.type && shared >= 1) || shared >= 2) {
      jobIds.push(job.id);
      stmts.push({
        sql: "UPDATE watch_state SET pushed_at = ?, push_json = ?, next_check_at = ? WHERE ns = ? AND entry_id = ? AND stop_reason IS NULL",
        params: [now.toISOString(), JSON.stringify(event), now.toISOString(), ctx.ns, job.id],
      });
    }
  }
  await ctx.db.batch(stmts);
  return { id: event.id, jobIds };
}

export async function markNotificationOpened(rt: Runtime, notificationId: string): Promise<void> {
  const n = await readNotification(rt, notificationId);
  if (!n) throw new NotFoundError(`notification ${notificationId}`);
  const { ctx } = rt;
  const at = ctx.now().toISOString();
  const jobIds = n.jobId ? [n.jobId] : (n.items ?? []).flatMap((i) => (i.jobId ? [i.jobId] : []));
  const first = await ctx.db.execute(
    "UPDATE notifications SET opened_at = ? WHERE ns = ? AND id = ? AND opened_at IS NULL",
    [at, ctx.ns, notificationId],
  );
  if (!first.rowsAffected) return;
  await ctx.db.batch(
    jobIds.flatMap((id) => [
      { sql: "UPDATE watch_state SET engaged_at = ? WHERE ns = ? AND entry_id = ?", params: [at, ctx.ns, id] },
      feedbackStmt(rt, n.user, id, "opened"),
    ]),
  );
}

export async function recordNotificationFeedback(
  rt: Runtime,
  notificationId: string,
  value: "useful" | "not_for_me" | "snooze" | "stop",
): Promise<void> {
  if (!["useful", "not_for_me", "snooze", "stop"].includes(value))
    throw new ValidationError(["feedback is useful, not_for_me, snooze or stop"]);
  const n = await readNotification(rt, notificationId);
  if (!n) throw new NotFoundError(`notification ${notificationId}`);
  const jobIds = n.jobId ? [n.jobId] : (n.items ?? []).flatMap((i) => (i.jobId ? [i.jobId] : []));
  const { ctx } = rt;
  for (const id of jobIds) {
    const job = await getJob(rt, id);
    if (!job) continue;
    if (value === "useful") {
      await ctx.db.batch([
        {
          sql: "UPDATE watch_state SET engaged_at = ? WHERE ns = ? AND entry_id = ?",
          params: [ctx.now().toISOString(), ctx.ns, id],
        },
        feedbackStmt(rt, n.user, id, "useful"),
      ]);
    } else if (value === "not_for_me") {
      await ctx.db.batch([
        feedbackStmt(rt, n.user, id, "dismissed"),
        stopStmt(rt, id, "user_stopped", ctx.now().toISOString()),
      ]);
    } else if (value === "snooze") {
      if (!job.stopReason) await snoozeJob(rt, id, new Date(ctx.now().getTime() + DAY_MS).toISOString());
    } else {
      await cancelJob(rt, id, "user_stopped");
    }
  }
}

export function feedbackStmt(
  rt: Runtime,
  subject: string,
  jobId: string,
  column: "opened" | "useful" | "dismissed" | "ignored",
): Stmt {
  return {
    sql: `INSERT INTO watch_feedback (ns, subject, category, ${column}) SELECT ns, ?, coalesce(category, kind, 'watch'), 1 FROM watch_state WHERE ns = ? AND entry_id = ?
          ON CONFLICT (ns, subject, category) DO UPDATE SET ${column} = watch_feedback.${column} + 1`,
    params: [subject, rt.ctx.ns, jobId],
  };
}

/** Events older than `eventRetentionDays` (§2.2). One indexed delete, no model (I8). */
export async function pruneEvents(ctx: StoreContext, retentionDays: number): Promise<number> {
  const { rowsAffected } = await ctx.db.execute("DELETE FROM events WHERE ns = ? AND at < ?", [
    ctx.ns,
    eventCutoff(ctx, retentionDays),
  ]);
  return rowsAffected;
}

/** Whether `tick` has events past retention, so an alarm-driven host still prunes. */
export async function eventsPastRetention(ctx: StoreContext, retentionDays: number): Promise<boolean> {
  const { rows } = await ctx.db.execute("SELECT 1 AS n FROM events WHERE ns = ? AND at < ? LIMIT 1", [
    ctx.ns,
    eventCutoff(ctx, retentionDays),
  ]);
  return !!rows[0];
}

function eventCutoff(ctx: StoreContext, retentionDays: number): string {
  return new Date(ctx.now().getTime() - retentionDays * DAY_MS).toISOString();
}

function witnessedFields(e: LoggedEvent, issues: string[]): { source?: string; text?: string; quote?: string } | null {
  const out: { source?: string; text?: string; quote?: string } = {};
  if (e.source !== undefined) {
    if (typeof e.source !== "string" || !e.source.trim() || e.source.trim().length > MAX_WITNESS_SOURCE) {
      issues.push(`source is where this was seen, at most ${MAX_WITNESS_SOURCE} characters`);
    } else out.source = e.source.trim();
  }
  if (e.text !== undefined) {
    if (typeof e.text !== "string" || !e.text.trim() || e.text.length > MAX_WITNESS_TEXT) {
      issues.push(`text is what was seen, at most ${MAX_WITNESS_TEXT} characters`);
    } else out.text = e.text.trim();
  }
  if (e.quote !== undefined) {
    if (typeof e.quote !== "string" || !e.quote.trim() || e.quote.length > MAX_WITNESS_QUOTE) {
      issues.push(`quote is at most ${MAX_WITNESS_QUOTE} characters`);
    } else out.quote = e.quote.trim();
  }
  return out.source || out.text || out.quote ? out : null;
}

function mergeWitness(data: unknown, witnessed: { source?: string; text?: string; quote?: string }): unknown {
  if (data == null) return witnessed;
  if (typeof data === "object" && !Array.isArray(data)) return { ...(data as Record<string, unknown>), ...witnessed };
  return { ...witnessed, data };
}

function textOf(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(textOf).join(" ");
  if (typeof v === "object")
    return Object.values(v as Record<string, unknown>)
      .map(textOf)
      .join(" ");
  return "";
}

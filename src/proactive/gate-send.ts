import type { Runtime } from "../core/runtime.js";
import { defaultSessionId } from "../core/time.js";
import { newId } from "../core/util.js";
import { CLEAR_GUARDS, isCasConflict } from "../storage/cas.js";
import type { Stmt } from "../storage/driver.js";
import { firstLine, readNotification } from "./gate-read.js";
import type { DeliveryDeps, Notification, PendingNotification } from "./gate-types.js";

const MAX_DIGEST_ITEMS = 10;

export async function deliverCritical(
  deps: DeliveryDeps,
  p: PendingNotification,
  dayStart: Date,
): Promise<boolean | null> {
  const { rt } = deps;
  const { ns, db } = rt.ctx;
  try {
    await db.batch([
      {
        sql: `INSERT INTO cas_guard (ok) SELECT COUNT(*) FROM notifications
          WHERE ns = ? AND id = ? AND critical = 1 AND status = 'pending'`,
        params: [ns, p.id],
      },
      {
        sql: "UPDATE notifications SET status = 'sending' WHERE ns = ? AND id = ? AND critical = 1 AND status = 'pending'",
        params: [ns, p.id],
      },
      {
        sql: `INSERT INTO cas_guard (ok) SELECT CASE WHEN COUNT(*) <= ? THEN 1 ELSE 0 END
          FROM notifications WHERE ns = ? AND subject = ? AND critical = 1
          AND (status = 'sending' OR (status = 'delivered' AND delivered_at >= ?))`,
        params: [rt.opts.notifications.criticalPerDay, ns, p.user, dayStart.toISOString()],
      },
      CLEAR_GUARDS,
    ]);
  } catch (err) {
    if (!isCasConflict(err)) throw err;
    return null;
  }
  return sendClaimed(deps, p, "time-critical");
}

export async function deliverOne(deps: DeliveryDeps, p: PendingNotification, why: string): Promise<boolean> {
  const { ctx } = deps.rt;
  const claimed = await ctx.db.execute(
    "UPDATE notifications SET status = 'sending' WHERE ns = ? AND id = ? AND status = 'pending' AND deliver_at <= ?",
    [ctx.ns, p.id, ctx.now().toISOString()],
  );
  if (claimed.rowsAffected !== 1) return false;
  return sendClaimed(deps, p, why);
}

async function sendClaimed(deps: DeliveryDeps, p: PendingNotification, why: string): Promise<boolean> {
  const { rt } = deps;
  const { ctx } = rt;
  const at = ctx.now().toISOString();
  let messageId: string | null = null;
  try {
    const n = await readNotification(rt, p.id);
    if (!n) throw new Error(`missing notification ${p.id}`);
    messageId = await speak(
      deps,
      { ...n, status: "delivered", deliveredAt: at, messageId: null, reason: why },
      p.message,
    );
  } catch (err) {
    await ctx.db.execute("UPDATE notifications SET status = 'pending' WHERE ns = ? AND id = ? AND status = 'sending'", [
      ctx.ns,
      p.id,
    ]);
    rt.fail("notify", err);
    return false;
  }
  await ctx.db.batch([
    {
      sql: "UPDATE notifications SET status = 'delivered', delivered_at = ?, reason = ?, message_id = ? WHERE ns = ? AND id = ?",
      params: [at, why, messageId, ctx.ns, p.id],
    },
    ...(p.jobId ? sentStmts(rt, p.jobId, p.user, at) : []),
  ]);
  rt.emit({
    type: "notify",
    user: p.user,
    notificationId: p.id,
    jobIds: p.jobId ? [p.jobId] : [],
    status: "delivered",
    reason: why,
    at,
  });
  return true;
}

export async function deliverDigest(
  deps: DeliveryDeps,
  subject: string,
  items: PendingNotification[],
): Promise<boolean> {
  const { rt } = deps;
  const { ctx } = rt;
  const at = ctx.now().toISOString();
  const id = newId("n", ctx.now());
  const shown = items.slice(0, MAX_DIGEST_ITEMS);
  const lines = shown.map((p) => `- ${firstLine(p.summary?.length ? p.summary : p.message)}`);
  if (items.length > shown.length) lines.push(`- and ${items.length - shown.length} more`);
  const message = `${items.length} small things from today:\n${lines.join("\n")}`;
  const deliverTo = items[0]?.deliverTo ?? null;
  try {
    await ctx.db.batch([
      {
        sql: `INSERT INTO notifications (id, ns, subject, kind, status, reason, message, deliver_to, deliver_at, created_at)
            VALUES (?, ?, ?, 'digest', 'sending', ?, ?, ?, ?, ?)`,
        params: [id, ctx.ns, subject, "over the daily cap", message, deliverTo, at, at],
      },
      ...items.map((p) => ({
        sql: "UPDATE notifications SET status = 'sending', digest_id = ? WHERE ns = ? AND id = ? AND status = 'pending' AND deliver_at <= ?",
        params: [id, ctx.ns, p.id, at],
      })),
      {
        sql: `INSERT INTO cas_guard (ok) SELECT CASE WHEN COUNT(*) = ? THEN 1 ELSE 0 END FROM notifications
            WHERE ns = ? AND digest_id = ? AND status = 'sending'`,
        params: [items.length, ctx.ns, id],
      },
      CLEAR_GUARDS,
    ]);
  } catch (err) {
    if (!isCasConflict(err)) throw err;
    return false;
  }
  let messageId: string | null = null;
  try {
    const n = await readNotification(rt, id);
    if (!n) throw new Error(`missing notification ${id}`);
    messageId = await speak(deps, { ...n, status: "delivered", deliveredAt: at, messageId: null }, message);
  } catch (err) {
    await ctx.db.batch([
      { sql: "DELETE FROM notifications WHERE ns = ? AND id = ?", params: [ctx.ns, id] },
      {
        sql: "UPDATE notifications SET status = 'pending', digest_id = NULL WHERE ns = ? AND digest_id = ?",
        params: [ctx.ns, id],
      },
    ]);
    rt.fail("notify", err);
    return false;
  }
  await ctx.db.batch([
    {
      sql: "UPDATE notifications SET status = 'delivered', delivered_at = ?, message_id = ? WHERE ns = ? AND id = ?",
      params: [at, messageId, ctx.ns, id],
    },
    {
      sql: "UPDATE notifications SET status = 'digested', delivered_at = ?, reason = 'in a digest' WHERE ns = ? AND digest_id = ?",
      params: [at, ctx.ns, id],
    },
    ...items.flatMap((p) => (p.jobId ? sentStmts(rt, p.jobId, subject, at) : [])),
  ]);
  rt.emit({
    type: "notify",
    user: subject,
    notificationId: id,
    jobIds: items.flatMap((p) => (p.jobId ? [p.jobId] : [])),
    status: "delivered",
    reason: "digest",
    at,
  });
  return true;
}

function sentStmts(rt: Runtime, jobId: string, subject: string, at: string): Stmt[] {
  return [
    {
      sql: "UPDATE watch_state SET alerts_sent = alerts_sent + 1, fired_at = ? WHERE ns = ? AND entry_id = ?",
      params: [at, rt.ctx.ns, jobId],
    },
    {
      sql: `INSERT INTO watch_feedback (ns, subject, category, sent) SELECT ns, ?, coalesce(category, kind, 'watch'), 1 FROM watch_state WHERE ns = ? AND entry_id = ?
            ON CONFLICT (ns, subject, category) DO UPDATE SET sent = watch_feedback.sent + 1`,
      params: [subject, rt.ctx.ns, jobId],
    },
  ];
}

async function speak(deps: DeliveryDeps, n: Notification, text: string): Promise<string | null> {
  if (!deps.handler) throw new Error("no onNotify handler is registered");
  const result = await deps.handler(n);
  if (typeof result === "object" && result.spoken === false) return null;
  const messageId = await logMessage(deps, n, text);
  n.messageId = messageId;
  return messageId;
}

async function logMessage(deps: DeliveryDeps, n: Notification, text: string): Promise<string> {
  const sessionId = n.deliverTo ?? defaultSessionId(n.user, deps.rt.ctx.now());
  const logged = await deps.sessions.log(sessionId, { role: "assistant", content: text, user: n.user });
  return logged.messageId;
}

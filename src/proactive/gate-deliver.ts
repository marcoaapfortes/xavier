import { neverWake } from "../agent/rules.js";
import type { Runtime } from "../core/runtime.js";
import { atLocalTime, hhmm, startOfDay, wallDate } from "../core/time.js";
import { userRules } from "../recall/instructions.js";
import { subjectTimezone } from "../recall/recall.js";
import { quotedByUser } from "../storage/entries-build.js";
import { resolveSubject } from "../storage/subjects.js";
import { busyUntil, deliveryWindow, onTime, nextAllowed, ON_TIME, standInParam, standInSql } from "./gate-rules.js";
import { deliverCritical, deliverDigest, deliverOne } from "./gate-send.js";
import type { DeliveryDeps, NotificationKind, PendingNotification } from "./gate-types.js";

/** Delivers what is due: delivery hours, availability, the daily cap, ranking and the digest (§3.7 steps 4–6). */
export async function deliverDue(deps: DeliveryDeps, opts: { limit?: number } = {}): Promise<number> {
  const { rt } = deps;
  const { ctx } = rt;
  const now = ctx.now();
  if (!deps.handler) {
    const { rows } = await ctx.db.execute(
      "SELECT COUNT(*) AS n FROM notifications WHERE ns = ? AND status = 'pending' AND deliver_at <= ?",
      [ctx.ns, now.toISOString()],
    );
    if (Number(rows[0]?.n ?? 0))
      rt.emit({
        type: "run",
        role: "notify",
        user: null,
        status: "postponed",
        detail: "no onNotify handler is registered",
      });
    return 0;
  }
  const only = deps.user ? await resolveSubject(ctx, deps.user) : null;
  const { rows: subjects } = await ctx.db.execute(
    `SELECT DISTINCT n.subject FROM notifications n WHERE n.ns = ? AND n.status = 'pending' AND n.deliver_at <= ?
      ${only ? "AND n.subject = ?" : ""} ${deps.standIn ? standInSql("n", "deliver_at") : ""} LIMIT ?`,
    [
      ctx.ns,
      now.toISOString(),
      ...(only ? [only] : []),
      ...(deps.standIn ? [standInParam(now)] : []),
      opts.limit ?? 50,
    ],
  );
  let sent = 0;
  for (const s of subjects) sent += await deliverSubject(deps, String(s.subject));
  return sent;
}

async function deliverSubject(deps: DeliveryDeps, subject: string): Promise<number> {
  const { rt } = deps;
  const { ctx } = rt;
  const now = ctx.now();
  const tz = await subjectTimezone(ctx, subject);
  const { rows } = await ctx.db.execute(
    `SELECT n.id, n.deliver_to, n.entry_id, n.kind, n.message, n.summary, n.critical, n.created_at,
            w.origin, w.kind AS job_kind, w.snoozed_until, e.due_at, e.quote, e.origin_msg_ids, coalesce(w.deadline_at, e.due_at) AS deadline,
            (coalesce(f.useful, 0) + coalesce(f.opened, 0) + 1.0) / (coalesce(f.sent, 0) + coalesce(f.dismissed, 0) + 2.0) AS rate
       FROM notifications n
       LEFT JOIN watch_state w ON w.ns = n.ns AND w.entry_id = n.entry_id
       LEFT JOIN entries e ON e.ns = n.ns AND e.id = n.entry_id
       LEFT JOIN watch_feedback f ON f.ns = n.ns AND f.subject = n.subject AND f.category = w.category
      WHERE n.ns = ? AND n.subject = ? AND n.status = 'pending' AND n.deliver_at <= ?
        ${deps.standIn ? standInSql("n", "deliver_at") : ""}
      ORDER BY n.created_at, e.seq`,
    [ctx.ns, subject, now.toISOString(), ...(deps.standIn ? [standInParam(now)] : [])],
  );
  const pending: PendingNotification[] = rows.map((r) => ({
    id: String(r.id),
    deliverTo: (r.deliver_to as string | null) ?? null,
    user: subject,
    jobId: (r.entry_id as string | null) ?? null,
    kind: String(r.kind) as NotificationKind,
    message: typeof r.message === "string" ? r.message : "",
    summary: (r.summary as string | null) ?? null,
    critical: Number(r.critical) === 1,
    createdAt: String(r.created_at),
    origin: typeof r.origin === "string" ? r.origin : r.kind === "break" ? "implicit" : "explicit",
    jobKind: typeof r.job_kind === "string" ? r.job_kind : "watch",
    deadline: (r.deadline as string | null) ?? null,
    rate: Number(r.rate ?? 0.5),
  }));
  let sent = 0;

  const held = neverWake(await userRules(rt, subject));
  const timing = new Map<string, "hour" | "day">();
  const asked = new Set<string>();
  const check = async (r: (typeof rows)[number]) => {
    const due = {
      kind: String(r.job_kind),
      origin: String(r.origin),
      dueAt: (r.due_at as string | null) ?? null,
      snoozedUntil: (r.snoozed_until as string | null) ?? null,
    };
    const at = onTime(due, now, tz);
    if (!at) return;
    timing.set(String(r.id), at);
    if (due.kind === "reminder" || (await askedFor(rt, subject, r))) asked.add(String(r.id));
  };
  await Promise.all(rows.map(check));
  const dayStart = startOfDay(wallDate(now, tz), tz);
  for (const p of pending.filter((p) => p.critical)) {
    const delivered = held ? null : await deliverCritical(deps, p, dayStart);
    if (delivered) sent++;
    if (delivered === null) {
      const updated = await ctx.db.execute(
        "UPDATE notifications SET critical = 0 WHERE ns = ? AND id = ? AND status = 'pending' AND critical = 1",
        [ctx.ns, p.id],
      );
      if (updated.rowsAffected) p.critical = false;
    }
  }
  const { rows: count } = await ctx.db.execute(
    `SELECT COUNT(*) AS n FROM notifications WHERE ns = ? AND subject = ? AND critical = 0 AND status = 'delivered' AND delivered_at >= ? AND coalesce(reason, '') <> ?`,
    [ctx.ns, subject, dayStart.toISOString(), ON_TIME],
  );
  let remaining = rt.opts.notifications.perDay - Number(count[0]?.n ?? 0);
  const normal: PendingNotification[] = [];
  for (const p of pending.filter((p) => !p.critical)) {
    const free = asked.has(p.id);
    if (held || timing.get(p.id) !== "hour" || (!free && remaining <= 0)) normal.push(p);
    else if (await deliverOne(deps, p, free ? ON_TIME : "allowed")) {
      sent++;
      if (!free) remaining--;
    }
  }
  if (!normal.length) return sent;

  const window = await deliveryWindow(rt, subject, tz);
  const allowed = nextAllowed(now, window, tz);
  const busy = await busyUntil(rt, subject);
  const later = busy && busy > allowed ? nextAllowed(busy, window, tz) : allowed;
  if (later.getTime() > now.getTime()) {
    await defer(rt, normal, later, busy && busy > allowed ? "busy" : "outside delivery hours");
    return sent;
  }

  const today = (p: PendingNotification) => asked.has(p.id) && timing.get(p.id) === "day";
  for (const p of normal.filter(today)) if (await deliverOne(deps, p, ON_TIME)) sent++;
  const others = normal.filter((p) => !today(p));
  if (!others.length) return sent;

  const day = wallDate(now, tz);
  const tomorrow = atLocalTime({ ...day, d: day.d + 1 }, hhmm(window.from), tz);
  if (remaining <= 0) {
    await defer(rt, others, tomorrow, "the daily cap is reached");
    return sent;
  }
  const ranked = [...others].sort(
    (a, b) =>
      tier(a) - tier(b) ||
      b.rate - a.rate ||
      (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999") ||
      a.createdAt.localeCompare(b.createdAt),
  );
  const singles = ranked.length <= remaining ? ranked : ranked.slice(0, remaining - 1);
  for (const p of singles) if (await deliverOne(deps, p, "allowed")) sent++;
  const rest = ranked.slice(singles.length);
  const first = rest[0];
  if (first) {
    const group = rest.filter((p) => p.deliverTo === first.deliverTo);
    const elsewhere = rest.filter((p) => p.deliverTo !== first.deliverTo);
    if (elsewhere.length) await defer(rt, elsewhere, tomorrow, "the daily cap is reached");
    const delivered =
      group.length === 1 ? await deliverOne(deps, first, "allowed") : await deliverDigest(deps, subject, group);
    if (delivered) sent++;
  }
  return sent;
}

async function askedFor(rt: Runtime, user: string, r: Record<string, unknown>): Promise<boolean> {
  if (typeof r.quote !== "string" || typeof r.origin_msg_ids !== "string") return false;
  return quotedByUser(rt.ctx, { user, originMsgIds: JSON.parse(r.origin_msg_ids) as string[] }, r.quote);
}

function tier(p: PendingNotification): number {
  return p.origin === "explicit" || p.jobKind === "promise" ? 0 : 1;
}

async function defer(rt: Runtime, items: PendingNotification[], to: Date, why: string): Promise<void> {
  await rt.ctx.db.batch(
    items.map((p) => ({
      sql: "UPDATE notifications SET deliver_at = ?, reason = ? WHERE ns = ? AND id = ? AND status = 'pending'",
      params: [to.toISOString(), `deferred to ${to.toISOString()} (${why})`, rt.ctx.ns, p.id],
    })),
  );
  for (const p of items)
    rt.emit({
      type: "notify",
      user: p.user,
      notificationId: p.id,
      jobIds: p.jobId ? [p.jobId] : [],
      status: "deferred",
      reason: why,
      at: to.toISOString(),
    });
}

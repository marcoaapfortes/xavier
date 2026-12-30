import type { Runtime } from "../core/runtime.js";
import type { Action, Notification, NotificationKind, NotificationStatus } from "./gate-types.js";

const NOTIFICATION_SELECT = `id, subject, entry_id, kind, status, reason, message, summary, actions_json, event_key, deliver_to, critical,
  deliver_at, delivered_at, digest_id, merged_into, message_id, created_at`;

export function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

function colString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

function rowToNotification(r: Record<string, unknown>): Notification {
  const s = (k: string) => colString(r[k]);
  const actionsJson = s("actions_json");
  return {
    id: s("id") ?? "",
    user: s("subject") ?? "",
    kind: (s("kind") ?? "alert") as NotificationKind,
    status: (s("status") === "sending" ? "pending" : s("status")) as NotificationStatus,
    reason: s("reason"),
    message: s("message") ?? "",
    summary: s("summary"),
    actions: actionsJson ? (JSON.parse(actionsJson) as Action[]) : [],
    eventKey: s("event_key"),
    deliverTo: s("deliver_to"),
    critical: Number(r.critical) === 1,
    deliverAt: s("deliver_at"),
    deliveredAt: s("delivered_at"),
    jobId: s("entry_id"),
    digestId: s("digest_id"),
    mergedInto: s("merged_into"),
    messageId: s("message_id"),
    createdAt: s("created_at") ?? "",
  };
}

export async function readNotification(rt: Runtime, id: string): Promise<Notification | null> {
  const { rows } = await rt.ctx.db.execute(`SELECT ${NOTIFICATION_SELECT} FROM notifications WHERE ns = ? AND id = ?`, [
    rt.ctx.ns,
    id,
  ]);
  return rows[0] ? withItems(rt, rowToNotification(rows[0])) : null;
}

async function withItems(rt: Runtime, n: Notification): Promise<Notification> {
  if (n.kind !== "digest") return n;
  const { rows: items } = await rt.ctx.db.execute(
    "SELECT id, entry_id, message FROM notifications WHERE ns = ? AND digest_id = ? ORDER BY created_at, id",
    [rt.ctx.ns, n.id],
  );
  n.items = items.map((i) => ({
    id: colString(i.id) ?? "",
    jobId: (i.entry_id as string | null) ?? null,
    message: colString(i.message) ?? "",
  }));
  return n;
}

/** The gate's log for a subject, newest first: the record behind "why did you message me?" (§3.7). */
export async function listNotifications(
  rt: Runtime,
  subject: string,
  opts: { status?: NotificationStatus; limit?: number } = {},
): Promise<Notification[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
  const { rows } = await rt.ctx.db.execute(
    `SELECT ${NOTIFICATION_SELECT} FROM notifications WHERE ns = ? AND subject = ? ${opts.status ? "AND status = ?" : ""}
      ORDER BY created_at DESC, id DESC LIMIT ?`,
    [rt.ctx.ns, subject, ...(opts.status ? [opts.status] : []), limit],
  );
  return Promise.all(rows.map((r) => withItems(rt, rowToNotification(r))));
}

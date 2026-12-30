import { ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { newId } from "../core/util.js";
import { closeChapterStmts, openChapterStmts } from "../storage/chapters.js";
import type { Stmt } from "../storage/driver.js";
import { relativeDateIssue } from "../storage/entries.js";
import { citedEvent } from "./reviewer-ops.js";
import {
  MAX_THREAD_CHARS,
  OPEN_THREAD_DAYS,
  REVIEWER,
  THREAD_CLOSINGS,
  THREAD_HOLDERS,
  TONES,
  type Lease,
  type Range,
  type ReviewPlan,
  type ShownEvent,
} from "./reviewer-schema.js";
import { date, DAY_MS, oneOf, str } from "./shared.js";

const MAX_EVENT_NOTES = 5;
const MAX_NOTE_CHARS = 1000;
const MAX_SUMMARY_CHARS = 1000;

export function journalStmt(
  rt: Runtime,
  lease: Lease,
  range: Range,
  tz: string,
  o: Record<string, unknown>,
  plan: ReviewPlan,
  events: readonly ShownEvent[],
): Stmt {
  const type = oneOf(o, "type", ["session_summary", "open_thread", "note"] as const) ?? "session_summary";
  if (type === "note") return noteFromEvent(rt, lease, range, o, plan, events);
  if (plan.written[type]) throw new ValidationError([`one ${type} per review`]);
  plan.written[type] = 1;
  const text = str(o, "text", true).trim();
  if (!text) throw new ValidationError(["text is empty"]);
  const max = type === "session_summary" ? MAX_SUMMARY_CHARS : MAX_THREAD_CHARS;
  if (text.length > max) throw new ValidationError([`the ${type} is longer than ${max} characters`]);
  if (type === "open_thread") {
    const relative = relativeDateIssue(text);
    if (relative) throw new ValidationError([relative]);
  } else if (o.holder !== undefined && o.holder !== "user") {
    throw new ValidationError(["holder is only for an open_thread"]);
  }
  const at = rt.ctx.now();
  const first = range.messages[0];
  const last = range.messages.at(-1);
  if (!first || !last) throw new ValidationError(["range has no messages"]);
  const expires =
    type === "open_thread"
      ? (date(o, "expires_at", tz) ?? new Date(at.getTime() + OPEN_THREAD_DAYS * DAY_MS).toISOString())
      : null;
  const holder = type === "open_thread" ? (oneOf(o, "holder", THREAD_HOLDERS) ?? "user") : null;
  return {
    sql: `INSERT INTO journal (id, ns, subject, type, content, session_id, author, agent_id, created_at, from_seq, to_seq, expires_at, holder, chapter_id)
          VALUES (?, ?, ?, ?, ?, ?, 'reviewer', ?, ?, ?, ?, ?, ?, (SELECT c.id FROM chapters c WHERE c.ns = ? AND c.subject = ? AND c.ended_at IS NULL))`,
    params: [
      newId("j", at),
      rt.ctx.ns,
      lease.user,
      type,
      text,
      lease.sessionId,
      REVIEWER.agentId,
      at.toISOString(),
      first.seq,
      last.seq,
      expires,
      holder,
      rt.ctx.ns,
      lease.user,
    ],
  };
}

function noteFromEvent(
  rt: Runtime,
  lease: Lease,
  range: Range,
  o: Record<string, unknown>,
  plan: ReviewPlan,
  events: readonly ShownEvent[],
): Stmt {
  const event = citedEvent(o, events, plan);
  if (!event) throw new ValidationError(["a note from the reviewer cites the app event it keeps"]);
  if (plan.eventNotes >= MAX_EVENT_NOTES)
    throw new ValidationError([`at most ${MAX_EVENT_NOTES} notes from events in one review`]);
  plan.eventNotes += 1;
  const text = str(o, "text", true).trim();
  if (!text) throw new ValidationError(["text is empty"]);
  if (text.length > MAX_NOTE_CHARS) throw new ValidationError([`text is longer than ${MAX_NOTE_CHARS} characters`]);
  const at = rt.ctx.now();
  const first = range.messages[0];
  const last = range.messages.at(-1);
  if (!first || !last) throw new ValidationError(["range has no messages"]);
  return {
    sql: `INSERT INTO journal (id, ns, subject, type, content, session_id, author, agent_id, created_at, from_seq, to_seq, evidence_event_id, chapter_id)
          VALUES (?, ?, ?, 'note', ?, ?, 'reviewer', ?, ?, ?, ?, ?, (SELECT c.id FROM chapters c WHERE c.ns = ? AND c.subject = ? AND c.ended_at IS NULL))`,
    params: [
      newId("j", at),
      rt.ctx.ns,
      lease.user,
      text,
      lease.sessionId,
      REVIEWER.agentId,
      at.toISOString(),
      first.seq,
      last.seq,
      event.id,
      rt.ctx.ns,
      lease.user,
    ],
  };
}

export async function chapterOp(
  rt: Runtime,
  lease: Lease,
  o: Record<string, unknown>,
  plan: ReviewPlan,
): Promise<Stmt[]> {
  if (plan.written.chapter) throw new ValidationError(["one chapter change per review"]);
  plan.written.chapter = 1;
  if (o.op === "open_chapter") {
    const { stmts } = await openChapterStmts(rt.ctx, lease.user, str(o, "label", true), REVIEWER);
    return stmts;
  }
  return closeChapterStmts(rt.ctx, lease.user, str(o, "id", true));
}

export function toneStmt(rt: Runtime, lease: Lease, o: Record<string, unknown>, plan: ReviewPlan): Stmt {
  if (plan.written.tone) throw new ValidationError(["one tone per review"]);
  plan.written.tone = 1;
  const tone = oneOf(o, "tone", TONES, true);
  return {
    sql: "UPDATE sessions SET tone = ? WHERE ns = ? AND session_id = ?",
    params: [tone === "sensitive" ? "sensitive" : null, rt.ctx.ns, lease.sessionId],
  };
}

export async function closeThread(rt: Runtime, lease: Lease, o: Record<string, unknown>): Promise<Stmt[]> {
  const id = str(o, "id", true);
  const reason = oneOf(o, "reason", THREAD_CLOSINGS, true);
  const open = "ns = ? AND id = ? AND subject = ? AND type = 'open_thread' AND archived_at IS NULL";
  const params = [rt.ctx.ns, id, lease.user];
  const { rows } = await rt.ctx.db.execute(`SELECT 1 FROM journal WHERE ${open}`, params);
  if (!rows[0]) throw new ValidationError([`no open thread ${id} for this subject`]);
  return [
    { sql: `INSERT INTO cas_guard (ok) SELECT COUNT(*) FROM journal WHERE ${open}`, params },
    {
      sql: `UPDATE journal SET archived_at = ?, closed_reason = ? WHERE ${open}`,
      params: [rt.ctx.now().toISOString(), reason, ...params],
    },
  ];
}

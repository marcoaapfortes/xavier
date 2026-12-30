import { NotFoundError, ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { defaultSessionId } from "../core/time.js";
import { newId } from "../core/util.js";
import { MAX_REVIEW_FAILURES, type ReviewResult, reviewSession } from "./sessions-review.js";

export { MAX_REVIEW_FAILURES, type ReviewResult } from "./sessions-review.js";

const MESSAGE_ROLES = ["user", "assistant"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

export interface LogMessage {
  role: MessageRole;
  content: string;
  /** Required the first time a session is logged; a session belongs to one subject. */
  user?: string;
  /** When it was said. Defaults to now. */
  at?: string;
  /**
   * Your app's id for this message, such as the host's message or turn id. Logging the same key
   * in a session again saves nothing and returns the first message. Use an id, not the text.
   */
  key?: string;
}

export interface LoggedMessage {
  sessionId: string;
  messageId: string;
  user: string;
  /** True when `key` was already logged in this session, so nothing was saved. */
  duplicate: boolean;
}

export interface Message {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  createdAt: string;
}

const UNREVIEWED = `m.ns = s.ns AND m.session_id = s.session_id
  AND m.seq > coalesce((SELECT c.seq FROM messages c WHERE c.ns = s.ns AND c.id = s.reviewed_through_msg_id), 0)`;

export class Sessions {
  constructor(private readonly rt: Runtime) {}

  /**
   * Logs one message. Without a session id, the subject's current 4-hour window is used,
   * so apps with no session concept still get reviewable sessions (§3.2).
   */
  async log(sessionId: string | null | undefined, message: LogMessage): Promise<LoggedMessage> {
    const { ctx } = this.rt;
    const issues: string[] = [];
    if (!MESSAGE_ROLES.includes(message.role)) issues.push(`role must be one of ${MESSAGE_ROLES.join(", ")}`);
    if (typeof message.content !== "string" || !message.content.trim()) issues.push("content is empty");
    if (message.at !== undefined && Number.isNaN(Date.parse(message.at)))
      issues.push(`at is not a date: ${message.at}`);
    if (!sessionId && !message.user) issues.push("a user is needed to pick a session");
    if (
      message.key !== undefined &&
      (typeof message.key !== "string" || !message.key.trim() || message.key.length > 200)
    )
      issues.push("key must be a non-empty string of at most 200 characters");
    if (issues.length) throw new ValidationError(issues);

    const at = message.at ? new Date(message.at) : ctx.now();
    const id = sessionId?.length ? sessionId : defaultSessionId(message.user ?? "", at);
    const existing = await this.subjectOf(id);
    const subject = existing ?? message.user;
    if (!subject) throw new ValidationError([`session ${id} is new; pass the user it belongs to`]);
    if (existing && message.user && existing !== message.user) {
      throw new ValidationError([`session ${id} belongs to ${existing}, not ${message.user}`]);
    }

    const key = message.key ?? null;
    const first = key === null ? null : await this.byKey(id, key);
    if (first) return { sessionId: id, messageId: first, user: subject, duplicate: true };

    const messageId = newId("m", at);
    const iso = at.toISOString();
    await ctx.db.batch([
      {
        sql: `INSERT INTO messages (id, ns, session_id, role, content, created_at, client_key) VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (ns, session_id, client_key) DO NOTHING`,
        params: [messageId, ctx.ns, id, message.role, message.content, iso, key],
      },
      {
        sql: `INSERT INTO sessions (ns, session_id, subject, last_message_at) VALUES (?, ?, ?, ?)
              ON CONFLICT (ns, session_id) DO UPDATE SET
                last_message_at = CASE WHEN sessions.last_message_at > excluded.last_message_at THEN sessions.last_message_at ELSE excluded.last_message_at END,
                ended_at = NULL`,
        params: [ctx.ns, id, subject, iso],
      },
    ]);
    const saved = key === null ? messageId : ((await this.byKey(id, key)) ?? messageId);
    return { sessionId: id, messageId: saved, user: subject, duplicate: saved !== messageId };
  }

  private async byKey(sessionId: string, key: string): Promise<string | null> {
    const { rows } = await this.rt.ctx.db.execute(
      "SELECT id FROM messages WHERE ns = ? AND session_id = ? AND client_key = ?",
      [this.rt.ctx.ns, sessionId, key],
    );
    return rows[0] ? String(rows[0].id) : null;
  }

  async messages(sessionId: string, opts: { limit?: number } = {}): Promise<Message[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
    const { rows } = await this.rt.ctx.db.execute(
      `SELECT * FROM (SELECT id, session_id, role, content, created_at, seq FROM messages
         WHERE ns = ? AND session_id = ? ORDER BY seq DESC LIMIT ?) latest ORDER BY seq`,
      [this.rt.ctx.ns, sessionId, limit],
    );
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      role: String(r.role) as MessageRole,
      content: String(r.content),
      createdAt: String(r.created_at),
    }));
  }

  /** Marks a session finished: it is reviewable now instead of after `idleMinutes` (§3.2). */
  async end(sessionId: string): Promise<void> {
    const { ctx } = this.rt;
    const { rowsAffected } = await ctx.db.execute("UPDATE sessions SET ended_at = ? WHERE ns = ? AND session_id = ?", [
      ctx.now().toISOString(),
      ctx.ns,
      sessionId,
    ]);
    if (!rowsAffected) throw new NotFoundError(`session ${sessionId}`);
  }

  /** Sessions that meet a §3.2 trigger, oldest activity first. */
  async due(limit: number): Promise<{ sessionId: string; user: string }[]> {
    const { ctx, opts } = this.rt;
    const now = ctx.now();
    const idleBefore = new Date(now.getTime() - opts.sessions.idleMinutes * 60_000).toISOString();
    const { rows } = await ctx.db.execute(
      `SELECT s.session_id, s.subject FROM sessions s
        WHERE s.ns = ?
          AND (s.review_lease_until IS NULL OR s.review_lease_until < ?)
          AND s.review_failures < ?
          AND EXISTS (SELECT 1 FROM messages m WHERE ${UNREVIEWED})
          AND (s.last_message_at <= ? OR s.ended_at IS NOT NULL
               OR (SELECT count(*) FROM messages m WHERE ${UNREVIEWED}) >= ?)
        ORDER BY s.last_message_at LIMIT ?`,
      [
        ctx.ns,
        now.toISOString(),
        MAX_REVIEW_FAILURES,
        idleBefore,
        opts.sessions.reviewEveryMessages,
        Math.max(1, limit),
      ],
    );
    return rows.map((r) => ({ sessionId: String(r.session_id), user: String(r.subject) }));
  }

  /** When the next review falls due, for a timer (§3.2): now if one already is, `null` if none is pending. */
  async nextDue(): Promise<Date | null> {
    const { ctx, opts } = this.rt;
    const { rows } = await ctx.db.execute(
      `SELECT min(CASE WHEN s.ended_at IS NOT NULL OR (SELECT count(*) FROM messages m WHERE ${UNREVIEWED}) >= ? THEN '' ELSE s.last_message_at END) AS t
         FROM sessions s
        WHERE s.ns = ? AND s.review_failures < ? AND EXISTS (SELECT 1 FROM messages m WHERE ${UNREVIEWED})`,
      [opts.sessions.reviewEveryMessages, ctx.ns, MAX_REVIEW_FAILURES],
    );
    const t = rows[0]?.t;
    if (typeof t !== "string") return null;
    if (t === "") return ctx.now();
    return new Date(Date.parse(t) + opts.sessions.idleMinutes * 60_000);
  }

  /**
   * One review run over the next unreviewed range (§3.2): lease, snapshot, review, then
   * commit with the cursor, or leave everything as it was.
   */
  async review(sessionId: string): Promise<ReviewResult> {
    const subject = await this.subjectOf(sessionId);
    if (subject === null) throw new NotFoundError(`session ${sessionId}`);
    return reviewSession(this.rt, sessionId, subject);
  }

  /** Clears a quarantine after a person has looked at the session (§3.5). */
  async retry(sessionId: string): Promise<void> {
    const { ctx } = this.rt;
    const { rowsAffected } = await ctx.db.execute(
      "UPDATE sessions SET review_failures = 0 WHERE ns = ? AND session_id = ?",
      [ctx.ns, sessionId],
    );
    if (!rowsAffected) throw new NotFoundError(`session ${sessionId}`);
  }

  /** The latest message of each role in a session, for post-turn capture and tool provenance. */
  async lastExchange(sessionId: string): Promise<{ user: Message | null; assistant: Message | null }> {
    const recent = await this.messages(sessionId, { limit: 20 });
    const last = (role: MessageRole) => [...recent].reverse().find((m) => m.role === role) ?? null;
    return { user: last("user"), assistant: last("assistant") };
  }

  async subjectOf(sessionId: string): Promise<string | null> {
    const { rows } = await this.rt.ctx.db.execute("SELECT subject FROM sessions WHERE ns = ? AND session_id = ?", [
      this.rt.ctx.ns,
      sessionId,
    ]);
    return rows[0] ? String(rows[0].subject) : null;
  }
}

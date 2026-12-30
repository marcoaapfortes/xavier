import { ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { newId } from "../core/util.js";
import { reviewRange, snapshot } from "../pipeline/reviewer.js";

export interface ReviewResult {
  sessionId: string;
  /** `failed`: the reviewer's output stayed invalid after a repair; nothing was written (§3.5). */
  status: "ok" | "skipped" | "postponed" | "busy" | "failed";
  /** Messages in the reviewed range. */
  messages: number;
  /** Entry operations committed. */
  written?: number;
  /** Unreviewed messages remain after this range (I8). */
  more?: boolean;
  detail?: string;
}

/** After this many failed runs a session waits for a human (§3.5). */
export const MAX_REVIEW_FAILURES = 3;

const LEASE_MS = 5 * 60_000;

export async function reviewSession(rt: Runtime, sessionId: string, subject: string): Promise<ReviewResult> {
  const { ctx } = rt;
  const run = newId("run", ctx.now());
  const now = ctx.now();
  const { rowsAffected } = await ctx.db.execute(
    `UPDATE sessions SET review_lease_until = ?, review_lease_owner = ?
      WHERE ns = ? AND session_id = ? AND (review_lease_until IS NULL OR review_lease_until < ?)`,
    [new Date(now.getTime() + LEASE_MS).toISOString(), run, ctx.ns, sessionId, now.toISOString()],
  );
  if (!rowsAffected) {
    rt.emit({ type: "run", role: "reviewer", user: subject, sessionId, status: "busy" });
    return { sessionId, status: "busy", messages: 0 };
  }

  const done = (r: ReviewResult): ReviewResult => {
    rt.emit({
      type: "run",
      role: "reviewer",
      user: subject,
      sessionId,
      status: r.status,
      ...(r.detail ? { detail: r.detail } : {}),
    });
    return r;
  };
  try {
    for (let attempt = 0; ; attempt++) {
      const range = await snapshot(rt, sessionId, rt.opts.sessions.reviewMaxMessages);
      const messages = range.messages.length;
      if (!messages) return done({ sessionId, status: "skipped", messages: 0, detail: "nothing to review" });
      if (!rt.opts.models.reviewer) {
        return done({
          sessionId,
          status: "postponed",
          messages,
          detail: "no reviewer model is configured; the range stays unreviewed",
        });
      }

      const outcome = await reviewRange(rt, { sessionId, user: subject, run }, range);
      if (outcome.status === "ok") {
        if (outcome.rejected.length)
          rt.emit({ type: "rejected", role: "reviewer", user: subject, issues: outcome.rejected });
        const detail = `${outcome.written} written${outcome.skipped ? `, ${outcome.skipped} already saved` : ""}${outcome.summary ? ", summary" : ""}`;
        return done({ sessionId, status: "ok", messages, written: outcome.written, more: range.more, detail });
      }
      if (outcome.status === "postponed")
        return done({ sessionId, status: "postponed", messages, detail: outcome.detail });
      if (outcome.status === "invalid")
        return done(await recordFailure(rt, sessionId, subject, run, messages, outcome.issues));
      if (attempt >= 1 || !(await holdsLease(rt, sessionId, run))) {
        return done({
          sessionId,
          status: "busy",
          messages,
          detail: "memory changed during the review; the range stays unreviewed",
        });
      }
    }
  } finally {
    await ctx.db.execute(
      `UPDATE sessions SET review_lease_until = NULL, review_lease_owner = NULL
        WHERE ns = ? AND session_id = ? AND review_lease_owner = ?`,
      [ctx.ns, sessionId, run],
    );
  }
}

async function recordFailure(
  rt: Runtime,
  sessionId: string,
  subject: string,
  run: string,
  messages: number,
  issues: string[],
): Promise<ReviewResult> {
  const { ctx } = rt;
  await ctx.db.execute(
    "UPDATE sessions SET review_failures = review_failures + 1 WHERE ns = ? AND session_id = ? AND review_lease_owner = ?",
    [ctx.ns, sessionId, run],
  );
  const { rows } = await ctx.db.execute("SELECT review_failures FROM sessions WHERE ns = ? AND session_id = ?", [
    ctx.ns,
    sessionId,
  ]);
  const failures = Number(rows[0]?.review_failures ?? 0);
  rt.emit({ type: "rejected", role: "reviewer", user: subject, issues });
  rt.fail("reviewer", new ValidationError(issues));
  if (failures >= MAX_REVIEW_FAILURES) rt.emit({ type: "quarantine", sessionId, user: subject });
  return {
    sessionId,
    status: "failed",
    messages,
    detail: `invalid output after a repair (${failures} of ${MAX_REVIEW_FAILURES})`,
  };
}

async function holdsLease(rt: Runtime, sessionId: string, run: string): Promise<boolean> {
  const { rows } = await rt.ctx.db.execute(
    "SELECT 1 AS ok FROM sessions WHERE ns = ? AND session_id = ? AND review_lease_owner = ?",
    [rt.ctx.ns, sessionId, run],
  );
  return rows.length > 0;
}

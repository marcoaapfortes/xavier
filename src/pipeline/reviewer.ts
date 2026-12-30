import { ConflictError } from "../core/errors.js";
import type { ModelMessage } from "../core/model.js";
import type { Runtime } from "../core/runtime.js";
import { subjectTimezone } from "../recall/recall.js";
import type { Stmt } from "../storage/driver.js";
import { FORGOTTEN } from "../storage/forget.js";
import { buildReviewPlan } from "./reviewer-plan.js";
import { buildReviewInput } from "./reviewer-prompt.js";
import {
  REVIEWER,
  reviewSchema,
  type Lease,
  type Range,
  type RangeMessage,
  type ReviewOutcome,
} from "./reviewer-schema.js";
import { expireSuggestionsStmt, pendingSuggestions } from "../storage/suggestions.js";
import { MAX_SUGGESTIONS, suggestionsBlock } from "./reviewer-suggestions.js";
import { labelled, pushRepair, stripEmptySignals } from "./shared.js";

export {
  MAX_THREAD_CHARS,
  OPEN_THREAD_DAYS,
  REVIEW_SCHEMA,
  type Lease,
  type Range,
  type ReviewOutcome,
} from "./reviewer-schema.js";

/** Reads the range: unreviewed messages in order, at most `limit` (§3.2 step 2). */
export async function snapshot(rt: Runtime, sessionId: string, limit: number): Promise<Range> {
  const { ctx } = rt;
  const { rows } = await ctx.db.execute(
    `SELECT m.id, m.seq, m.role, m.content, m.created_at FROM messages m JOIN sessions s ON s.ns = m.ns AND s.session_id = m.session_id
      WHERE s.ns = ? AND s.session_id = ?
        AND m.seq > coalesce((SELECT c.seq FROM messages c WHERE c.ns = s.ns AND c.id = s.reviewed_through_msg_id), 0)
      ORDER BY m.seq LIMIT ?`,
    [ctx.ns, sessionId, limit + 1],
  );
  const { rows: prev } = await ctx.db.execute(
    `SELECT c.created_at FROM sessions s JOIN messages c ON c.ns = s.ns AND c.id = s.reviewed_through_msg_id
      WHERE s.ns = ? AND s.session_id = ?`,
    [ctx.ns, sessionId],
  );
  return {
    messages: rows.slice(0, limit).map((r, i) => ({
      ref: `m${i + 1}`,
      id: String(r.id),
      seq: Number(r.seq),
      role: String(r.role) as RangeMessage["role"],
      content: String(r.content),
      createdAt: String(r.created_at),
    })),
    more: rows.length > limit,
    since: prev[0] ? String(prev[0].created_at) : null,
  };
}

/**
 * Steps 3–5 of §3.2 for one range: the model call, validation with one repair, and the
 * commit that also moves the cursor and releases the lease.
 */
export async function reviewRange(rt: Runtime, lease: Lease, range: Range): Promise<ReviewOutcome> {
  const { user: subject } = lease;
  const tz = await subjectTimezone(rt.ctx, subject);
  const built = await buildReviewInput(rt, lease.sessionId, subject, tz, range);
  const suggestions = await pendingSuggestions(rt.ctx, subject, MAX_SUGGESTIONS);
  if (
    !suggestions.length &&
    range.messages.length > 0 &&
    range.messages.every((m) => m.content === FORGOTTEN) &&
    !built.notes.length &&
    !built.events.length &&
    !built.hasThreads
  ) {
    try {
      await rt.store.applyBatch([], REVIEWER, {
        before: [leaseGuard(rt, lease)],
        after: [advance(rt, lease, range)],
      });
      return { status: "ok", written: 0, skipped: 0, summary: false, rejected: [] };
    } catch (err) {
      if (err instanceof ConflictError) return { status: "conflict" };
      throw err;
    }
  }
  const text = [built.text, ...suggestionsBlock(suggestions, tz)].join("\n");
  const messages: ModelMessage[] = [{ role: "user", content: text }];
  const implicitWatches = rt.opts.proactive === "implicit";
  const hasSignals = rt.signals.keys.length > 0;
  const system = stripEmptySignals(rt.skill("reviewer").trimEnd(), hasSignals);
  const schema = reviewSchema({ implicitWatches, hasSignals, hasSuggestions: suggestions.length > 0 });

  let issues: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await rt.callModel("reviewer", { system, messages, schema }, subject);
    if (!result) return { status: "postponed", detail: "a daily limit was reached" };

    const plan = await buildReviewPlan(rt, lease, range, tz, result.output, built.notes, built.events, suggestions);
    issues = plan.issues;
    if (issues.length && plan.ops.length) {
      const r = await rt.store.applyBatch(plan.ops, REVIEWER, { dryRun: true, skipDuplicates: true });
      if (!r.ok) issues = byOp([...issues, ...labelled(r.issues, plan.labels)]);
    }
    if (!issues.length) {
      try {
        const r = await rt.store.applyBatch(plan.ops, REVIEWER, {
          before: [leaseGuard(rt, lease), ...plan.chapter],
          after: [
            ...plan.journal,
            ...plan.meta,
            ...plan.signals,
            expireSuggestionsStmt(rt.ctx),
            advance(rt, lease, range),
          ],
          skipDuplicates: true,
          touches: [...plan.keys].map((key) => ({ user: subject, key })),
        });
        if (r.ok) {
          return {
            status: "ok",
            written: plan.ops.length - r.skipped.length + plan.keys.size,
            skipped: r.skipped.length,
            summary: plan.journal.length > 0,
            rejected: plan.dropped,
          };
        }
        issues = labelled(r.issues, plan.labels);
      } catch (err) {
        if (err instanceof ConflictError) return { status: "conflict" };
        throw err;
      }
    }
    pushRepair(messages, result.output, issues);
  }
  return { status: "invalid", issues };
}

function leaseGuard(rt: Runtime, lease: Lease): Stmt {
  return {
    sql: "INSERT INTO cas_guard (ok) SELECT COUNT(*) FROM sessions WHERE ns = ? AND session_id = ? AND review_lease_owner = ?",
    params: [rt.ctx.ns, lease.sessionId, lease.run],
  };
}

function advance(rt: Runtime, lease: Lease, range: Range): Stmt {
  const last = range.messages.at(-1);
  return {
    sql: `UPDATE sessions SET reviewed_through_msg_id = ?, review_failures = 0, review_lease_until = NULL, review_lease_owner = NULL
           WHERE ns = ? AND session_id = ? AND review_lease_owner = ?`,
    params: [last?.id ?? null, rt.ctx.ns, lease.sessionId, lease.run],
  };
}

function byOp(issues: string[]): string[] {
  const n = (s: string) => Number(/^op (\d+)/.exec(s)?.[1] ?? 0);
  return [...issues].sort((a, b) => n(a) - n(b));
}

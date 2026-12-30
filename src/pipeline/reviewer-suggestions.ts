import { ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { localStamp } from "../core/time.js";
import { escapeMemory } from "../recall/instructions.js";
import type { Stmt } from "../storage/driver.js";
import type { BatchOp } from "../storage/entries.js";
import { contentHash } from "../storage/entries-validate.js";
import { closeSuggestionStmts, type Suggestion } from "../storage/suggestions.js";
import type { Lease } from "./reviewer-schema.js";
import { oneOf, str } from "./shared.js";

export const MAX_SUGGESTIONS = 20;
const MAX_REASON_CHARS = 200;
const SUGGESTED_KINDS = ["identity", "attribute", "relationship", "preference", "episode", "goal"] as const;

export function suggestionsBlock(suggestions: readonly Suggestion[], tz: string): string[] {
  if (!suggestions.length) return [];
  return [
    "",
    "<suggestions>",
    ...suggestions.map(
      (s) =>
        `[${s.id}] ${localStamp(s.createdAt, tz)} from agent ${escapeMemory(s.agentId ?? "unknown")}: ${escapeMemory(s.text)} | evidence: ${escapeMemory(s.evidence)}`,
    ),
    "</suggestions>",
  ];
}

/**
 * One decision on a shown suggestion. Accept adds an inferred fact that points back at the
 * suggestion; reject and duplicate close it. Each closes the row under a guard, so a second
 * run that finds it closed fails instead of applying it twice.
 */
export async function decideSuggestion(
  rt: Runtime,
  lease: Lease,
  o: Record<string, unknown>,
  shown: readonly Suggestion[],
  decided: Set<string>,
): Promise<{ op?: BatchOp; stmts: Stmt[] }> {
  const id = str(o, "id", true);
  const s = shown.find((x) => x.id === id);
  if (!s) throw new ValidationError([`no open suggestion ${id} in <suggestions>`]);
  if (decided.has(id)) throw new ValidationError([`suggestion ${id} is decided twice`]);
  decided.add(id);
  const { ctx } = rt;
  const decision = oneOf(o, "decision", ["accept", "reject", "duplicate"] as const, true);
  if (decision === "reject") {
    const reason = str(o, "reason", true).trim();
    if (reason.length > MAX_REASON_CHARS) throw new ValidationError([`reason is longer than ${MAX_REASON_CHARS}`]);
    return { stmts: closeSuggestionStmts(ctx, id, "rejected", reason) };
  }
  if (decision === "duplicate") {
    const of = str(o, "of", true);
    const { rows } = await ctx.db.execute(
      "SELECT 1 FROM entries WHERE ns = ? AND id = ? AND subject = ? AND status = 'active'",
      [ctx.ns, of, lease.user],
    );
    if (!rows[0]) throw new ValidationError([`no active entry ${of} for this subject`]);
    return { stmts: closeSuggestionStmts(ctx, id, "duplicate", null, of) };
  }
  const { rows: twin } = await ctx.db.execute(
    "SELECT id FROM entries WHERE ns = ? AND subject = ? AND status = 'active' AND content_hash = ?",
    [ctx.ns, lease.user, await contentHash(s.text)],
  );
  if (twin[0]) return { stmts: closeSuggestionStmts(ctx, id, "duplicate", null, String(twin[0].id)) };
  const kind = oneOf(o, "kind", SUGGESTED_KINDS, true);
  return {
    stmts: [],
    op: {
      op: "add",
      input: {
        path: `peers/${lease.user}.md`,
        user: lease.user,
        content: s.text,
        kind,
        basis: "inferred",
        confidence: o.confidence === "low" ? "low" : "medium",
        observedAt: s.createdAt,
        suggestionId: s.id,
      },
      extra: (entry) => closeSuggestionStmts(ctx, id, "accepted", null, entry.id),
    },
  };
}

import { ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import type { Suggestion } from "../storage/suggestions.js";
import { toBatchOp } from "./reviewer-ops.js";
import {
  ONE_EVENT,
  REVIEW_MAX_OPS,
  type Lease,
  type Range,
  type ReviewPlan,
  type ShownEvent,
  type ShownNote,
} from "./reviewer-schema.js";
import { chapterOp, closeThread, journalStmt, toneStmt } from "./reviewer-threads.js";
import { decideSuggestion } from "./reviewer-suggestions.js";
import { entrySignals, signalOp, watchOp } from "./reviewer-watches.js";
import { collectOpIssues, opLabel, parseOutput } from "./shared.js";

export async function buildReviewPlan(
  rt: Runtime,
  lease: Lease,
  range: Range,
  tz: string,
  output: unknown,
  notes: readonly ShownNote[],
  events: readonly ShownEvent[],
  suggestions: readonly Suggestion[] = [],
): Promise<ReviewPlan> {
  const plan: ReviewPlan = {
    ops: [],
    labels: [],
    journal: [],
    chapter: [],
    meta: [],
    written: {},
    issues: [],
    dropped: [],
    watches: 0,
    signals: [],
    keys: new Set(),
    usedEvents: new Set(),
    eventNotes: 0,
  };
  const raw = parseOutput(output);
  if (typeof raw === "string") {
    plan.issues.push(raw);
    return plan;
  }
  if (raw.length > REVIEW_MAX_OPS) plan.issues.push(`${raw.length} operations; at most ${REVIEW_MAX_OPS}`);
  const refs = new Map(range.messages.map((m) => [m.ref, m]));
  const decided = new Set<string>();

  for (const [i, o] of raw.slice(0, REVIEW_MAX_OPS).entries()) {
    const label = opLabel(i, o);
    try {
      if (o.op === "add_journal") {
        plan.journal.push(journalStmt(rt, lease, range, tz, o, plan, events));
        continue;
      }
      if (o.op === "close_thread") {
        plan.journal.push(...(await closeThread(rt, lease, o)));
        continue;
      }
      if (o.op === "decide_suggestion") {
        const { op, stmts } = await decideSuggestion(rt, lease, o, suggestions, decided);
        plan.journal.push(...stmts);
        if (op) {
          plan.ops.push(op);
          plan.labels.push(label);
        }
        continue;
      }
      if (o.op === "set_tone") {
        plan.meta.push(toneStmt(rt, lease, o, plan));
        continue;
      }
      if (o.op === "open_chapter" || o.op === "close_chapter") {
        plan.chapter.push(...(await chapterOp(rt, lease, o, plan)));
        continue;
      }
      if (o.op === "set_signal" || o.op === "close_signal") {
        plan.signals.push(...(await signalOp(rt, lease.user, o, plan)));
        continue;
      }
      const op =
        o.op === "add_watch"
          ? await watchOp(rt, lease, tz, refs, o, plan, label)
          : await toBatchOp(rt, lease.user, tz, refs, o, plan.dropped, label, notes, events, plan);
      if (!op) continue;
      if (o.signals !== undefined && (op.op === "add" || op.op === "supersede")) {
        if (op.op === "add" && op.input.evidenceEventId && !(op.input.originMsgIds ?? []).length)
          throw new ValidationError([ONE_EVENT]);
        op.extra = await entrySignals(rt, lease.user, o, op.input.basis, plan);
      }
      plan.ops.push(op);
      plan.labels.push(label);
    } catch (err) {
      collectOpIssues(plan.issues, label, err);
    }
  }
  return plan;
}

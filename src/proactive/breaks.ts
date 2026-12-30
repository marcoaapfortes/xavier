import {
  baselineHabits,
  breakKey,
  BREAKS_PER_TICK,
  daysSince,
  gap,
  habitDue,
  offeredAsAside,
  sensitiveSubject,
} from "./baseline.js";
import { alreadyKnown, checkRules, submit, type JobShape } from "./gate.js";
import { userRules } from "../recall/instructions.js";
import type { Runtime } from "../core/runtime.js";
import type { Entry } from "../core/types.js";

type BaselineHabit = Entry & { lastSeenAt: string };

function breakJob(e: Entry): JobShape {
  return {
    id: e.id,
    user: e.user ?? "",
    kind: "break",
    text: e.content,
    body: e.content,
    origin: "implicit",
    category: "habit",
    hint: null,
    deliverTo: null,
    dueAt: null,
    snoozedUntil: null,
    deadlineAt: null,
  };
}

function breakMessage(e: BaselineHabit, now: Date): { message: string; summary: string } {
  const days = daysSince(e.lastSeenAt, now);
  return {
    message: `Usually: ${e.content}. The last time was ${e.lastSeenAt.slice(0, 10)} — ${gap(days)} ago.`,
    summary: `Habit break: ${e.content}`,
  };
}

/**
 * One pass, called by `tick`: every due break goes to the notify gate, which decides
 * whether and when the host may deliver it (I19). Nothing is written to memory (I18). A
 * break already offered in conversation this cycle, one the user's own messages already
 * answer, and a subject in a hard moment all stay quiet. `explicit-only` and `off` emit
 * nothing at all: a break is implicit, so a ledger-style memory never speaks. Returns how
 * many are now pending.
 */
export async function emitBreaks(rt: Runtime, opts: { limit?: number } = {}): Promise<number> {
  const { ctx } = rt;
  const mode = rt.opts.proactive;
  if (mode !== "implicit") return 0;
  const limit = opts.limit ?? BREAKS_PER_TICK;
  if (limit <= 0) return 0;
  const now = ctx.now();
  const habits = (await baselineHabits(ctx)).filter(
    (e): e is BaselineHabit => e.lastSeenAt != null && habitDue(e, now),
  );
  if (!habits.length) return 0;
  habits.sort((a, b) => daysSince(b.lastSeenAt, now) - daysSince(a.lastSeenAt, now) || a.id.localeCompare(b.id));
  let pending = 0;
  for (const habit of habits) {
    if (pending >= limit) break;
    if (!habit.user) continue;
    if (await offeredAsAside(ctx, habit)) continue;
    if (await sensitiveSubject(ctx, habit.user)) continue;
    const job = breakJob(habit);
    if (checkRules(await userRules(rt, habit.user), job).blockedBy) continue;
    if (await alreadyKnown(rt, job, new Date(Date.parse(habit.lastSeenAt) + 1).toISOString())) continue;
    const decision = await submit(rt, job, { kind: "break", ...breakMessage(habit, now), eventKey: breakKey(habit) });
    await ctx.db.batch(decision.stmts);
    if (decision.status === "pending") pending++;
  }
  return pending;
}

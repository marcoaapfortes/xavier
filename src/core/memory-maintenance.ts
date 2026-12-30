import type { ReviewResult, Sessions } from "../agent/sessions.js";
import { garden, nextGarden } from "../pipeline/gardener.js";
import { emitBreaks } from "../proactive/breaks.js";
import { eventsPastRetention, pruneEvents, type Wakeups } from "../proactive/wakeups.js";
import { EMBED_BATCH, type Vectors } from "../recall/embed.js";
import type { TickResult } from "./memory-types.js";
import { expireSuggestions } from "../storage/suggestions.js";
import type { Runtime } from "./runtime.js";

const MAX_FLUSH_CHUNKS = 20;
const GARDEN_SETTLE_MS = 3_600_000;

export async function runLazyMaintenance(rt: Runtime, sessions: Sessions, vectors: Vectors | undefined): Promise<void> {
  await pruneEvents(rt.ctx, rt.opts.eventRetentionDays);
  await expireSuggestions(rt.ctx);
  if (vectors && (await vectors.embedPending()) > 0) return;
  if (rt.opts.models.reviewer) {
    const [due] = await sessions.due(1);
    if (due) {
      await sessions.review(due.sessionId);
      return;
    }
  }
  if (rt.opts.models.gardener) await garden(rt, { limit: 1, settledMs: GARDEN_SETTLE_MS });
}

export async function reviewDueSessions(sessions: Sessions, opts: { limit?: number } = {}): Promise<ReviewResult[]> {
  const out: ReviewResult[] = [];
  for (const s of await sessions.due(opts.limit ?? 10)) out.push(await sessions.review(s.sessionId));
  return out;
}

export async function flushSession(sessions: Sessions, sessionId: string): Promise<ReviewResult> {
  let r = await sessions.review(sessionId);
  let messages = r.messages;
  let written = r.written ?? 0;
  for (let i = 0; r.status === "ok" && r.more && i < MAX_FLUSH_CHUNKS; i++) {
    r = await sessions.review(sessionId);
    messages += r.messages;
    written += r.written ?? 0;
  }
  return { ...r, messages, written };
}

export async function runTick(
  rt: Runtime,
  sessions: Sessions,
  wakeups: Wakeups,
  vectors: Vectors | undefined,
  opts: { reviews?: number; tidies?: number; tasks?: number; embeds?: number; breaks?: number } = {},
): Promise<TickResult> {
  await pruneEvents(rt.ctx, rt.opts.eventRetentionDays);
  await expireSuggestions(rt.ctx);
  const reviews =
    rt.opts.models.reviewer && opts.reviews !== 0
      ? await reviewDueSessions(sessions, { limit: opts.reviews ?? 10 })
      : [];
  const tidies =
    rt.opts.models.gardener && opts.tidies !== 0
      ? await garden(rt, { limit: opts.tidies ?? 10, settledMs: GARDEN_SETTLE_MS })
      : [];
  const breaks = await emitBreaks(rt, { limit: opts.breaks });
  const run =
    opts.tasks === 0
      ? { checked: 0, fired: 0, resolved: 0, postponed: 0, delivered: 0 }
      : await wakeups.run({ limit: opts.tasks });
  let embedded = 0;
  try {
    for (let left = opts.embeds ?? 256; vectors && left > 0; ) {
      const n = await vectors.embedPending(Math.min(left, EMBED_BATCH * 4));
      if (!n) break;
      embedded += n;
      left -= n;
    }
  } catch (err) {
    rt.fail("embed", err);
  }
  return { reviews, tidies, tasks: run, embedded, breaks };
}

export async function nextMaintenanceTime(
  rt: Runtime,
  sessions: Sessions,
  wakeups: Wakeups,
  vectors: Vectors | undefined,
): Promise<Date | null> {
  const [wake, pastEvents, review, gardenDue, embedsPending] = await Promise.all([
    wakeups.next(),
    eventsPastRetention(rt.ctx, rt.opts.eventRetentionDays),
    rt.opts.models.reviewer ? sessions.nextDue() : Promise.resolve(null),
    rt.opts.models.gardener ? nextGarden(rt, GARDEN_SETTLE_MS) : Promise.resolve(null),
    vectors ? vectors.pending() : Promise.resolve(false),
  ]);
  const now = rt.ctx.now();
  const due = [wake, pastEvents ? now : null, review, gardenDue, embedsPending ? now : null].filter(
    (t): t is Date => t !== null,
  );
  return due.length ? new Date(Math.min(...due.map((t) => t.getTime()))) : null;
}

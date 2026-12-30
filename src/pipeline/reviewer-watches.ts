import { ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { resolveDate } from "../core/time.js";
import type { Entry, NewEntry } from "../core/types.js";
import { implicitAllowed } from "../proactive/gate.js";
import { BACKOFF_HOURS, WATCH_DAYS } from "../proactive/jobs.js";
import type { Stmt } from "../storage/driver.js";
import type { BatchOp } from "../storage/entries.js";
import { cited } from "./reviewer-ops.js";
import { ONE_EVENT, REVIEWER, type Lease, type RangeMessage, type ReviewPlan } from "./reviewer-schema.js";
import { date, DAY_MS, oneOf, str } from "./shared.js";
import { confidenceValue, type Signal } from "./signals.js";

export async function watchOp(
  rt: Runtime,
  lease: Lease,
  tz: string,
  refs: Map<string, RangeMessage>,
  o: Record<string, unknown>,
  plan: ReviewPlan,
  label: string,
): Promise<BatchOp | null> {
  const { ctx } = rt;
  const subject = lease.user;
  const text = str(o, "text", true).trim();
  const trimmedCheck = str(o, "check")?.trim();
  const check = trimmedCheck?.length ? trimmedCheck : text;
  const category = (str(o, "category") ?? "watch").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(category))
    throw new ValidationError(["category is a short lowercase slug, like email"]);
  const confidence = oneOf(o, "confidence", ["high", "medium", "low"] as const) ?? "medium";
  let hint: { tool: string; query?: string; event?: string } | null = null;
  if (o.hint !== undefined) {
    const h = o.hint as Record<string, unknown> | null;
    if (typeof h !== "object" || h === null || typeof h.tool !== "string" || !h.tool.trim())
      throw new ValidationError(["hint is {tool, query?, event?}"]);
    hint = {
      tool: h.tool.trim(),
      ...(typeof h.query === "string" ? { query: h.query } : {}),
      ...(typeof h.event === "string" ? { event: h.event } : {}),
    };
  }
  const from = cited(o, refs, true);
  const lastFrom = from.at(-1);
  if (!lastFrom) throw new ValidationError(['"from" must cite the messages it comes from, like ["m3"]']);
  const deadlineRaw = str(o, "deadline_at");
  const deadline = deadlineRaw ? resolveDate(deadlineRaw, tz) : null;
  if (deadlineRaw && !deadline) throw new ValidationError(["deadline_at is not a date"]);
  const drop = (why: string) => {
    plan.dropped.push(`${label}: ${why}, so the watch was not added`);
    return null;
  };
  const refused = await implicitAllowed(rt, subject, { text, body: check, category, hint });
  if (refused) return drop(refused);
  const { rows: fb } = await ctx.db.execute(
    "SELECT ignored, dismissed FROM watch_feedback WHERE ns = ? AND subject = ? AND category = ?",
    [ctx.ns, subject, category],
  );
  if (Number(fb[0]?.ignored ?? 0) + Number(fb[0]?.dismissed ?? 0) >= 2 && confidence !== "high")
    return drop(`the user has ignored ${category} watches before`);
  const { rows: running } = await ctx.db.execute(
    "SELECT COUNT(*) AS n FROM watch_state WHERE ns = ? AND subject = ? AND kind = 'watch' AND stop_reason IS NULL",
    [ctx.ns, subject],
  );
  if (Number(running[0]?.n ?? 0) + plan.watches >= rt.opts.notifications.maxActiveWatches)
    return drop("the user already has the most watches allowed");
  plan.watches++;

  const now = ctx.now();
  const expires = date(o, "expires_at", tz) ?? new Date(now.getTime() + WATCH_DAYS * DAY_MS).toISOString();
  const firstBackoffHours = BACKOFF_HOURS[0] ?? 1;
  const input: NewEntry = {
    path: `peers/${subject}.md`,
    user: subject,
    content: text,
    kind: "watch",
    basis: "inferred",
    confidence,
    originMsgIds: from.map((m) => m.id),
    observedAt: lastFrom.createdAt,
    expiresAt: expires,
  };
  return {
    op: "add",
    input,
    extra: (e) => [
      {
        sql: `INSERT INTO watch_state (ns, entry_id, subject, kind, origin, category, schedule, body, hint_json, deliver_to, deadline_at,
                on_expire, next_check_at, created_at)
              VALUES (?, ?, ?, 'watch', 'implicit', ?, '{"type":"backoff"}', ?, ?, ?, ?, 'silent', ?, ?)`,
        params: [
          ctx.ns,
          e.id,
          subject,
          category,
          check,
          hint ? JSON.stringify(hint) : null,
          lease.sessionId,
          deadline,
          new Date(now.getTime() + firstBackoffHours * 3_600_000).toISOString(),
          now.toISOString(),
        ],
      },
    ],
  };
}

export async function entrySignals(
  rt: Runtime,
  subject: string,
  o: Record<string, unknown>,
  basis: Entry["basis"] | undefined,
  plan: ReviewPlan,
): Promise<(e: Entry) => Stmt[]> {
  const raw = o.signals;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ValidationError(['signals is an object: {"dog.breed": "husky"}']);
  const confidence = confidenceValue(o.confidence);
  const kind = basis === "inferred" ? "inferred" : "explicit";
  const writes: { key: string; value: unknown; current: Signal | null }[] = [];
  for (const [key, v] of Object.entries(raw)) {
    const { value, current } = await signalValue(rt, subject, key, v, plan);
    rt.signals.write(
      { user: subject, key, value, sourceEntryId: "-", actor: REVIEWER, status: "active", kind, confidence },
      current,
    );
    writes.push({ key, value, current });
  }
  return (e) =>
    writes.flatMap(
      (w) =>
        rt.signals.write(
          {
            user: subject,
            key: w.key,
            value: w.value,
            sourceEntryId: e.id,
            actor: REVIEWER,
            status: "active",
            kind,
            confidence,
          },
          w.current,
        ).stmts,
    );
}

export async function signalOp(
  rt: Runtime,
  subject: string,
  o: Record<string, unknown>,
  plan: ReviewPlan,
): Promise<Stmt[]> {
  const key = str(o, "key", true);
  if (o.op === "close_signal") {
    if (plan.keys.has(key)) throw new ValidationError([`${key} is already changed in this run`]);
    const current = await rt.signals.current(subject, key);
    if (!current) throw new ValidationError([`${key} has no value to close`]);
    plan.keys.add(key);
    return rt.signals.close(current, REVIEWER);
  }
  const id = str(o, "id", true);
  const entry = await rt.store.get(id);
  if (entry?.user !== subject) throw new ValidationError([`no entry ${id} for this subject`]);
  if (entry.status !== "active")
    throw new ValidationError([`${id} is ${entry.status}; a signal needs an active entry`]);
  if (entry.evidenceEventId && entry.originMsgIds.length === 0) throw new ValidationError([ONE_EVENT]);
  const { value, current } = await signalValue(rt, subject, key, o.value, plan);
  return rt.signals.write(
    {
      user: subject,
      key,
      value,
      sourceEntryId: id,
      actor: REVIEWER,
      status: "active",
      kind: entry.basis === "inferred" ? "inferred" : "explicit",
      confidence: confidenceValue(o.confidence),
    },
    current,
  ).stmts;
}

async function signalValue(
  rt: Runtime,
  subject: string,
  key: string,
  raw: unknown,
  plan: ReviewPlan,
): Promise<{ value: unknown; current: Signal | null }> {
  if (plan.keys.has(key)) throw new ValidationError([`${key} is already set in this run`]);
  const checked = await rt.signals.check(key, raw);
  if ("issue" in checked) throw new ValidationError([checked.issue]);
  plan.keys.add(key);
  return { value: checked.value, current: await rt.signals.current(subject, key) };
}

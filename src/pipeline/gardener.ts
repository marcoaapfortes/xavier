import { ConflictError, ValidationError } from "../core/errors.js";
import type { ModelMessage } from "../core/model.js";
import type { Runtime } from "../core/runtime.js";
import { ymd } from "../core/time.js";
import { subjectTimezone } from "../recall/recall.js";
import type { Stmt } from "../storage/driver.js";
import type { BatchOp } from "../storage/entries.js";
import { buildGardenPlan } from "./gardener-plan.js";
import { buildGardenInput } from "./gardener-prompt.js";
import {
  emptyGardenPlan,
  GARDEN_BATCH,
  GARDENER,
  gardenSchema,
  type GardenInput,
  type TidyOptions,
  type GardenPlan,
  type TidyResult,
} from "./gardener-schema.js";
import { DAY_MS, labelled, pushRepair, rowString, stripEmptySignals } from "./shared.js";

export {
  GARDEN_BATCH,
  GARDEN_SCHEMA,
  RARELY_USED_DAYS,
  type TidyOptions,
  type TidyResult,
} from "./gardener-schema.js";

const HOLD_MS = 86_400_000;

/** One gardener run per subject that has work, oldest change first, until `limit` or a daily limit. */
export async function garden(rt: Runtime, opts: TidyOptions = {}): Promise<TidyResult[]> {
  if (!rt.opts.models.gardener) throw new ValidationError(["garden needs models.gardener"]);
  const limit = Math.max(1, Math.min(opts.limit ?? 10, 1000));
  const batch = Math.max(1, Math.min(opts.batch ?? GARDEN_BATCH, 500));
  const out: TidyResult[] = [];
  for (const subject of await dueSubjects(rt, limit, opts.settledMs ?? 0)) {
    const r = await gardenSubject(rt, subject, batch);
    rt.emit({
      type: "run",
      role: "gardener",
      user: subject,
      status: runStatus(r.status),
      ...(r.issues ? { detail: r.issues.join("; ") } : {}),
    });
    out.push(r);
    if (r.status === "postponed") break;
  }
  return out;
}

async function dueSubjects(rt: Runtime, limit: number, settledMs = 0): Promise<(string | null)[]> {
  const { db, ns } = rt.ctx;
  const now = rt.ctx.now();
  const iso = now.toISOString();
  const { rows } = await db.execute(
    `SELECT s, at FROM (
       SELECT s, MIN(at) AS at FROM (
         SELECT subject AS s, updated_at AS at FROM entries WHERE ns = ? AND dirty = 1 AND status = 'active' AND updated_at <= ?
         UNION ALL
         SELECT subject, created_at FROM journal WHERE ns = ? AND archived_at IS NULL AND type IN ('note', 'session_summary') AND created_at < ?
         UNION ALL
         SELECT subject, expires_at FROM entries
          WHERE ns = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at < ? AND kind = 'state' AND author <> 'user'
       ) due GROUP BY s
     ) g
     WHERE NOT EXISTS (SELECT 1 FROM xavier_meta m WHERE m.key = ? || coalesce(g.s, '') AND m.value > ?)
     ORDER BY at, s NULLS FIRST LIMIT ?`,
    [
      ns,
      new Date(now.getTime() - settledMs).toISOString(),
      ns,
      new Date(now.getTime() - rt.opts.journalDays * DAY_MS).toISOString(),
      ns,
      iso,
      `garden_hold:${ns}:`,
      iso,
      limit,
    ],
  );
  return rows.map((r) => (r.s == null ? null : rowString(r.s)));
}

/** When the next subject falls due for gardening, for a timer; `null` when nothing is pending. A hold delays its subject. */
export async function nextGarden(rt: Runtime, settledMs = 0): Promise<Date | null> {
  const { db, ns } = rt.ctx;
  const { rows } = await db.execute(
    `SELECT g.at, g.k, m.value AS hold FROM (
       SELECT s, k, MIN(at) AS at FROM (
         SELECT subject AS s, updated_at AS at, 0 AS k FROM entries WHERE ns = ? AND dirty = 1 AND status = 'active'
         UNION ALL
         SELECT subject, created_at, 1 FROM journal WHERE ns = ? AND archived_at IS NULL AND type IN ('note', 'session_summary')
         UNION ALL
         SELECT subject, expires_at, 2 FROM entries
          WHERE ns = ? AND status = 'active' AND expires_at IS NOT NULL AND kind = 'state' AND author <> 'user'
       ) due GROUP BY s, k
     ) g LEFT JOIN xavier_meta m ON m.key = ? || coalesce(g.s, '')`,
    [ns, ns, ns, `garden_hold:${ns}:`],
  );
  const wait = [settledMs, rt.opts.journalDays * DAY_MS, 0];
  let next: number | null = null;
  for (const r of rows) {
    const t = Math.max(Date.parse(String(r.at)) + (wait[Number(r.k)] ?? 0), r.hold ? Date.parse(rowString(r.hold)) : 0);
    next = next === null ? t : Math.min(next, t);
  }
  return next === null ? null : new Date(next);
}

async function gardenSubject(rt: Runtime, subject: string | null, batch = GARDEN_BATCH): Promise<TidyResult> {
  const tz = await subjectTimezone(rt.ctx, subject);
  const input = await buildGardenInput(rt, subject, tz, batch);
  const base = { user: subject, rows: input.changed.length };
  const expiredOps: BatchOp[] = input.expired.map((e) => ({
    op: "archive",
    id: e.id,
    reason: `expired ${ymd(e.expiresAt ?? "", tz)}`,
    expectedVersion: e.version,
  }));

  if ((!input.changed.length && !input.journal.length) || (input.changed.length > 0 && isNoOpGarden(input))) {
    if (!expiredOps.length) {
      await rt.ctx.db.batch(clearStmts(rt, subject, input));
      return { ...base, status: "skipped", written: 0, digests: 0 };
    }
    return commit(
      rt,
      subject,
      input,
      { ...emptyGardenPlan(), ops: expiredOps, labels: expiredOps.map(() => "expired") },
      base,
    );
  }

  const messages: ModelMessage[] = [{ role: "user", content: input.text }];
  const hasSignals = rt.signals.keys.length > 0;
  const system = stripEmptySignals(rt.skill("gardener").trimEnd(), hasSignals);
  const schema = gardenSchema({ hasSignals });
  let issues: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await rt.callModel("gardener", { system, messages, schema }, subject);
    if (!result) return { ...base, status: "postponed", written: 0, digests: 0 };
    const plan = await buildGardenPlan(rt, subject, tz, input, result.output);
    issues = plan.issues;
    if (issues.length && plan.ops.length) {
      const r = await rt.store.applyBatch(plan.ops, GARDENER, { dryRun: true });
      if (!r.ok) issues = [...issues, ...labelled(r.issues, plan.labels)];
    }
    if (!issues.length) {
      plan.ops.push(...expiredOps);
      plan.labels.push(...expiredOps.map(() => "expired"));
      const r = await commit(rt, subject, input, plan, base);
      if (r.status !== "invalid") return r;
      issues = r.issues ?? [];
    }
    pushRepair(messages, result.output, issues);
  }
  rt.emit({ type: "rejected", role: "gardener", user: subject, issues });
  await rt.ctx.db.batch([
    ...clearStmts(rt, subject, input),
    {
      sql: "INSERT INTO xavier_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      params: [holdKey(rt, subject), new Date(rt.ctx.now().getTime() + HOLD_MS).toISOString()],
    },
  ]);
  return { ...base, status: "invalid", written: 0, digests: 0, issues };
}

function isNoOpGarden(input: GardenInput): boolean {
  if (
    input.neighbours.length ||
    input.hasChangedOverlap ||
    input.rare.length ||
    input.overflow.length ||
    input.journal.length ||
    input.insightAllowed ||
    input.hasBrokenPremise ||
    input.signals.some((s) => s.dirty)
  ) {
    return false;
  }
  let episodes = 0;
  let outcomes = 0;
  for (const e of input.shown.values()) {
    if (e.kind === "episode") {
      episodes++;
      if (e.outcomeOf) outcomes++;
    }
  }
  return episodes < 3 && outcomes < 3;
}

function runStatus(s: TidyResult["status"]): "ok" | "skipped" | "postponed" | "busy" | "failed" {
  return s === "conflict" ? "busy" : s === "invalid" ? "failed" : s;
}

function holdKey(rt: Runtime, subject: string | null): string {
  return `garden_hold:${rt.ctx.ns}:${subject ?? ""}`;
}

async function commit(
  rt: Runtime,
  subject: string | null,
  input: GardenInput,
  plan: GardenPlan,
  base: { user: string | null; rows: number },
): Promise<TidyResult> {
  try {
    const r = await rt.store.applyBatch(plan.ops, GARDENER, {
      before: plan.before,
      after: [...plan.after, ...clearStmts(rt, subject, input)],
      touches: subject == null ? [] : [...plan.keys].map((key) => ({ user: subject, key })),
    });
    if (!r.ok) {
      return {
        ...base,
        status: "invalid",
        written: 0,
        digests: 0,
        issues: labelled(r.issues, plan.labels),
      };
    }
    return { ...base, status: "ok", written: plan.ops.length + plan.keys.size + plan.digests, digests: plan.digests };
  } catch (err) {
    if (err instanceof ConflictError) return { ...base, status: "conflict", written: 0, digests: 0 };
    throw err;
  }
}

function clearStmts(rt: Runtime, subject: string | null, input: GardenInput): Stmt[] {
  const { ns } = rt.ctx;
  const seen = (pairs: [string, number][]) => JSON.stringify(pairs);
  const where = (t: string) =>
    `EXISTS (SELECT 1 FROM json_each(?) j WHERE json_extract(j.value, '$[0]') = ${t}.id AND CAST(json_extract(j.value, '$[1]') AS INTEGER) = ${t}.version)`;
  return [
    {
      sql: `UPDATE entries SET dirty = 0 WHERE ns = ? AND dirty = 1 AND ${where("entries")}`,
      params: [ns, seen(input.changed.map((e) => [e.id, e.version]))],
    },
    {
      sql: "UPDATE entries SET dirty = 0 WHERE ns = ? AND subject IS NOT DISTINCT FROM ? AND dirty = 1 AND status <> 'active'",
      params: [ns, subject],
    },
    {
      sql: `UPDATE signals SET dirty = 0 WHERE ns = ? AND dirty = 1 AND ${where("signals")}`,
      params: [ns, seen(input.signals.filter((s) => s.dirty).map((s) => [s.id, s.version]))],
    },
  ];
}

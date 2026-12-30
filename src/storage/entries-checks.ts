import { isCasConflict, withCasRetry } from "./cas.js";
import type { SqlDriver, Stmt } from "./driver.js";
import { DECLINED, validateShape } from "./entries-validate.js";
import { ENTRY_SELECT, insertEntrySql, rowToEntry } from "./entry-row.js";
import { ConflictError, DuplicateError, NotFoundError, ValidationError } from "../core/errors.js";
import type { Actor, Entry } from "../core/types.js";
import { jsonList } from "../core/util.js";
import type { Signals } from "../pipeline/signals.js";
import type { Vectors } from "../recall/embed.js";

export interface StoreContext {
  db: SqlDriver;
  ns: string;
  now: () => Date;
  /** For a subject with no timezone of its own. Default UTC. */
  timezone?: string;
  /** Set when the app passes `embed` (§4.2): search adds a vector candidate list. */
  vectors?: Vectors;
}

export async function getEntry(ctx: StoreContext, id: string): Promise<Entry | null> {
  const { rows } = await ctx.db.execute(`SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.id = ?`, [
    ctx.ns,
    id,
  ]);
  return rows[0] ? rowToEntry(rows[0]) : null;
}

export async function mustGetEntry(ctx: StoreContext, id: string): Promise<Entry> {
  const e = await getEntry(ctx, id);
  if (!e) throw new NotFoundError(`entry ${id}`);
  return e;
}

export async function findDuplicate(ctx: StoreContext, e: Pick<Entry, "user" | "contentHash">): Promise<string | null> {
  const { rows } = await ctx.db.execute(
    "SELECT id FROM entries WHERE ns = ? AND coalesce(subject, '') = ? AND content_hash = ? AND status = 'active' LIMIT 1",
    [ctx.ns, e.user ?? "", e.contentHash],
  );
  return rows[0] ? String(rows[0].id) : null;
}

export async function validateEntry(ctx: StoreContext, e: Entry, actor: Actor, previous?: Entry): Promise<void> {
  const issues = await premiseIssues(ctx, e, validateShape(e, actor));
  if (issues.length) throw new ValidationError(issues);

  if (previous?.contentHash !== e.contentHash) {
    const existing = await findDuplicate(ctx, e);
    if (existing && existing !== e.id) throw new DuplicateError(existing);
  }
}

export async function checkEntry(
  ctx: StoreContext,
  e: Entry,
  actor: Actor,
  previous: Entry | undefined,
  leaving: ReadonlySet<string>,
): Promise<string[]> {
  const issues = await premiseIssues(ctx, e, validateShape(e, actor));
  if (!issues.length && previous?.contentHash !== e.contentHash) {
    const existing = await findDuplicate(ctx, e);
    if (existing && existing !== e.id && !leaving.has(existing)) issues.push(`already saved as ${existing}`);
  }
  return issues;
}

async function premiseIssues(ctx: StoreContext, e: Entry, issues: string[]): Promise<string[]> {
  if (e.basis === "inferred" && e.premiseIds.length > 0) {
    const { rows } = await ctx.db.execute(
      "SELECT id, kind FROM entries WHERE ns = ? AND status = 'active' AND id IN (SELECT value FROM json_each(?))",
      [ctx.ns, jsonList(e.premiseIds)],
    );
    const active = new Set(rows.map((r) => String(r.id)));
    const missing = e.premiseIds.filter((p) => !active.has(p));
    if (missing.length) issues.push(`premises must be active entries: ${missing.join(", ")}`);
    if (e.kind === "insight" && rows.some((r) => r.kind === "insight"))
      issues.push("an insight cannot be built on another insight");
    if (e.author !== "user" && e.author !== "app") {
      const { rows: declined } = await ctx.db.execute(
        `SELECT id, premise_ids FROM entries WHERE ns = ? AND subject IS NOT DISTINCT FROM ? AND status = 'archived' AND basis = 'inferred'
           AND archived_reason = ? AND id <> ? LIMIT 200`,
        [ctx.ns, e.user, DECLINED, e.id],
      );
      const mine = [...new Set(e.premiseIds)].sort().join(",");
      const same = declined.find(
        (r) => [...new Set(JSON.parse(String(r.premise_ids)) as string[])].sort().join(",") === mine,
      );
      if (same) issues.push(`the subject declined ${String(same.id)}, inferred from the same premises`);
    }
  }
  if (e.outcomeOf != null) {
    const { rows } = await ctx.db.execute("SELECT subject FROM entries WHERE ns = ? AND id = ?", [ctx.ns, e.outcomeOf]);
    if (!rows[0] || (rows[0].subject ?? null) !== e.user)
      issues.push(`outcome_of: no entry ${e.outcomeOf} for this subject`);
  }
  return issues;
}

export function snapshotStmt(ctx: StoreContext, entry: Entry, actor: Actor, at: string): Stmt {
  return {
    sql: "INSERT INTO history (ns, table_name, row_id, version, content_json, author, agent_id, created_at) VALUES (?, 'entries', ?, ?, ?, ?, ?, ?)",
    params: [ctx.ns, entry.id, entry.version, JSON.stringify(entry), actor.author, actor.agentId ?? null, at],
  };
}

export function insertEntryStmts(ctx: StoreContext, entry: Entry, actor: Actor): Stmt[] {
  return [insertEntrySql(entry), snapshotStmt(ctx, entry, actor, entry.updatedAt)];
}

export function trackSignals(
  signals: Signals | null,
  pairs: { user: string; key: string }[],
  leaving: string[],
): Promise<() => Promise<void>> {
  return signals ? signals.track(pairs, leaving) : Promise.resolve(() => Promise.resolve());
}

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "message" in err) return String(err.message);
  return String(err);
}

export async function commitEntry(
  ctx: StoreContext,
  signals: Signals | null,
  stmts: Stmt[],
  entry: Entry,
  touches: { user: string; key: string }[] = [],
  leaving: string[] = [],
): Promise<void> {
  const done = await trackSignals(signals, touches, leaving);
  try {
    await ctx.db.batch(stmts);
    await done();
  } catch (err) {
    const msg = errorText(err);
    if (msg.includes("entries_active_hash")) {
      throw new DuplicateError((await findDuplicate(ctx, entry)) ?? "unknown");
    }
    if (isCasConflict(err)) throw new ConflictError(`entry changed while ${entry.id} was being written`);
    if (msg.includes("signals_current"))
      throw new ConflictError(`a signal changed while ${entry.id} was being written`);
    throw err;
  }
}

export function casLoop<T>(expectedVersion: number | undefined, attempt: () => Promise<T>): Promise<T> {
  return expectedVersion === undefined ? withCasRetry(attempt) : attempt();
}

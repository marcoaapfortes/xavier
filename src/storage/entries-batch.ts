import { CLEAR_GUARDS, guard, isCasConflict } from "./cas.js";
import type { Stmt } from "./driver.js";
import {
  buildEntry,
  buildSupersession,
  citing,
  editedEntry,
  withRule,
  type PrefetchedUserMessages,
} from "./entries-build.js";
import {
  checkEntry,
  errorText,
  findDuplicate,
  getEntry,
  insertEntryStmts,
  snapshotStmt,
  type StoreContext,
  trackSignals,
} from "./entries-checks.js";
import { archived, checkAuthority, checkExpected, validateShape } from "./entries-validate.js";
import { ENTRY_SELECT, rowToEntry, updateEntrySql } from "./entry-row.js";
import { ConflictError, NotFoundError, ValidationError, XavierError } from "../core/errors.js";
import type { Actor, Entry, EntryPatch, NewEntry } from "../core/types.js";
import { jsonList } from "../core/util.js";
import type { Signals } from "../pipeline/signals.js";

/** One operation of `EntryStore.applyBatch`. */
export type BatchOp =
  /** `extra` adds statements for the new entry to the same batch, e.g. a watch's state row (§3.7). */
  | { op: "add"; input: NewEntry; extra?: (entry: Entry) => Stmt[] }
  /** `originMsgIds` joins the entry's sources, so a forget also finds the messages that corrected or repeated it (§6.2). */
  | { op: "edit"; id: string; patch: EntryPatch; originMsgIds?: string[]; expectedVersion?: number }
  | {
      op: "supersede";
      id: string;
      input: Partial<NewEntry> & Pick<NewEntry, "content">;
      expectedVersion?: number;
      extra?: (entry: Entry) => Stmt[];
    }
  | { op: "archive"; id: string; reason: string; expectedVersion?: number }
  /** The fact was said again: one more mention, confirmed at `at` (§3.9.4). Metadata only, so any author may do it. */
  | { op: "confirm"; id: string; at: string; originMsgIds?: string[]; expectedVersion?: number };

export interface BatchOptions {
  /** Validates without writing. */
  dryRun?: boolean;
  /** Statements that run first in the same batch, e.g. a lease guard (§3.2). */
  before?: Stmt[];
  /** Statements that run last in the same batch, e.g. advancing a review cursor (§3.5 step 5). */
  after?: Stmt[];
  /**
   * An add whose fact is already saved and stays active becomes a no-op instead of an
   * issue: a reviewer re-reading a range finds its own writes there (§3.2 step 5).
   */
  skipDuplicates?: boolean;
  /** Signal keys the batch's own statements change, so `signals.onChange` hears about them (§2.2). */
  touches?: { user: string; key: string }[];
}

/**
 * `entries[i]` is what `ops[i]` wrote, or the existing entry for a skipped duplicate.
 * On failure `issues[i]` lists what is wrong with `ops[i]`, and nothing was written.
 */
export type BatchResult = { ok: true; entries: Entry[]; skipped: number[] } | { ok: false; issues: string[][] };

export async function applyEntryBatch(
  ctx: StoreContext,
  signals: Signals | null,
  ops: BatchOp[],
  actor: Actor,
  opts: BatchOptions = {},
): Promise<BatchResult> {
  const at = ctx.now().toISOString();
  const issues: string[][] = ops.map(() => []);
  const results: (Entry | null)[] = ops.map(() => null);
  const skipped: number[] = [];
  const guards: Stmt[] = [];
  const archives: Stmt[] = [];
  const edits: Stmt[] = [];
  const adds: Stmt[] = [];
  const leaving = new Set<string>();
  for (const op of ops) if (op.op === "archive" || op.op === "supersede") leaving.add(op.id);
  const touched = new Map<string, number>();
  const claimed = new Map<string, number>();
  const addIssues = (i: number, ...msgs: string[]) => {
    issues[i]?.push(...msgs);
  };
  const claim = (e: Entry, i: number) => {
    const key = `${e.user ?? ""}\u0000${e.contentHash}`;
    const other = claimed.get(key);
    if (other !== undefined) addIssues(i, `the same fact appears twice (operation ${other + 1})`);
    else claimed.set(key, i);
  };

  const { entries: prefetchedEntries, messages: prefetchedMsgs } = await prefetchBatch(ctx, ops, actor);

  for (const [i, op] of ops.entries()) {
    try {
      if (op.op === "add") {
        const entry = await withRule(ctx, await buildEntry(ctx, op.input, actor, at), actor, undefined, prefetchedMsgs);
        if (opts.skipDuplicates && !validateShape(entry, actor).length) {
          const existing = await findDuplicate(ctx, entry);
          if (existing && !leaving.has(existing)) {
            results[i] = await getEntry(ctx, existing);
            skipped.push(i);
            continue;
          }
        }
        addIssues(i, ...(await checkEntry(ctx, entry, actor, undefined, leaving)));
        claim(entry, i);
        results[i] = entry;
        adds.push(...insertEntryStmts(ctx, entry, actor), ...(op.extra?.(entry) ?? []));
        continue;
      }
      const other = touched.get(op.id);
      if (other !== undefined) throw new ValidationError([`${op.id} is already changed by operation ${other + 1}`]);
      touched.set(op.id, i);
      const current = prefetchedEntries.get(op.id);
      if (!current) throw new NotFoundError(`entry ${op.id}`);
      checkExpected(current, op.expectedVersion);
      if (op.op === "confirm") {
        if (current.status !== "active")
          throw new ValidationError([`${op.id} is ${current.status}; only active entries can be confirmed`]);
        if (Number.isNaN(Date.parse(op.at))) throw new ValidationError([`not a date: ${op.at}`]);
        const next: Entry = {
          ...citing(current, op.originMsgIds),
          mentions: current.mentions + 1,
          lastConfirmedAt: op.at,
          version: current.version + 1,
          updatedAt: at,
        };
        guards.push(guard("entries", ctx.ns, op.id, current.version));
        results[i] = next;
        edits.push(updateEntrySql(next), snapshotStmt(ctx, next, actor, at));
        continue;
      }
      if (op.op === "supersede") {
        const r = await buildSupersession(ctx, current, op.input, actor, at, prefetchedMsgs);
        addIssues(i, ...(await checkEntry(ctx, r.entry, actor, undefined, leaving)));
        claim(r.entry, i);
        results[i] = r.entry;
        if (r.retired) {
          guards.push(guard("entries", ctx.ns, current.id, current.version));
          edits.push(updateEntrySql(r.retired), snapshotStmt(ctx, r.retired, actor, at));
        }
        adds.push(...insertEntryStmts(ctx, r.entry, actor), ...(op.extra?.(r.entry) ?? []));
        continue;
      }
      checkAuthority(actor, current, op.op);
      guards.push(guard("entries", ctx.ns, op.id, current.version));
      if (op.op === "archive") {
        const next = archived(current, op.reason, actor, at);
        results[i] = next;
        archives.push(updateEntrySql(next), snapshotStmt(ctx, next, actor, at));
      } else {
        const next = await editedEntry(ctx, citing(current, op.originMsgIds), op.patch, actor, at, prefetchedMsgs);
        addIssues(i, ...(await checkEntry(ctx, next, actor, current, leaving)));
        claim(next, i);
        results[i] = next;
        edits.push(updateEntrySql(next), snapshotStmt(ctx, next, actor, at));
      }
    } catch (err) {
      if (err instanceof ValidationError) addIssues(i, ...err.issues);
      else if (err instanceof XavierError) addIssues(i, err.message);
      else throw err;
    }
  }

  if (issues.some((list) => list.length)) return { ok: false, issues };
  const before = opts.before ?? [];
  const after = opts.after ?? [];
  const writes = [...archives, ...edits, ...adds];
  if ((writes.length || before.length || after.length) && !opts.dryRun) {
    const done = await trackSignals(signals, opts.touches ?? [], [...leaving]);
    try {
      await ctx.db.batch([...before, ...guards, ...writes, ...after, CLEAR_GUARDS]);
      await done();
    } catch (err) {
      if (isCasConflict(err)) throw new ConflictError("entries changed while the batch was being written; read again");
      const msg = errorText(err);
      if (msg.includes("signals_current"))
        throw new ConflictError("a signal in the batch changed meanwhile; read again");
      if (msg.includes("entries_active_hash"))
        throw new ConflictError("a fact in the batch was saved elsewhere meanwhile; read again");
      throw err;
    }
  }
  return { ok: true, entries: results.filter((e): e is Entry => e !== null), skipped };
}

async function prefetchBatch(
  ctx: StoreContext,
  ops: BatchOp[],
  actor: Actor,
): Promise<{ entries: Map<string, Entry>; messages: PrefetchedUserMessages }> {
  const opIds = [...new Set(ops.flatMap((op) => (op.op === "add" ? [] : [op.id])))];
  const msgIds =
    actor.author === "lead"
      ? [
          ...new Set(
            ops.flatMap((op) =>
              (op.op === "add" || op.op === "supersede") && op.input.quote ? (op.input.originMsgIds ?? []) : [],
            ),
          ),
        ]
      : [];
  const [{ rows: entryRows }, { rows: msgRows }] = await Promise.all([
    opIds.length
      ? ctx.db.execute(
          `SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.id IN (SELECT value FROM json_each(?))`,
          [ctx.ns, jsonList(opIds)],
        )
      : Promise.resolve({ rows: [] }),
    msgIds.length
      ? ctx.db.execute(
          `SELECT m.id, m.content, s.subject FROM messages m JOIN sessions s ON s.ns = m.ns AND s.session_id = m.session_id
            WHERE m.ns = ? AND m.role = 'user' AND m.id IN (SELECT value FROM json_each(?))`,
          [ctx.ns, jsonList(msgIds)],
        )
      : Promise.resolve({ rows: [] }),
  ]);
  const entries = new Map(
    entryRows.map((r) => {
      const e = rowToEntry(r);
      return [e.id, e] as const;
    }),
  );
  const messages = new Map<string, { user: string; content: string } | null>(msgIds.map((id) => [id, null]));
  for (const r of msgRows) messages.set(String(r.id), { user: String(r.subject), content: String(r.content) });
  return { entries, messages };
}

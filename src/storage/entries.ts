import { CLEAR_GUARDS, guard, withCasRetry } from "./cas.js";
import type { Stmt } from "./driver.js";
import { applyEntryBatch, type BatchOp, type BatchOptions, type BatchResult } from "./entries-batch.js";
import { buildEntry, buildSupersession, citing, editedEntry, withRule } from "./entries-build.js";
import {
  casLoop,
  commitEntry,
  getEntry,
  insertEntryStmts,
  mustGetEntry,
  snapshotStmt,
  type StoreContext,
  validateEntry,
} from "./entries-checks.js";
import { archived, checkAuthority, checkExpected } from "./entries-validate.js";
import { ENTRY_SELECT, rowToEntry, updateEntrySql } from "./entry-row.js";
import { ValidationError } from "../core/errors.js";
import type { Actor, Author, Entry, EntryHistory, EntryPatch, EntryVersion, NewEntry } from "../core/types.js";
import type { Signals } from "../pipeline/signals.js";

export type { StoreContext } from "./entries-checks.js";
export type { BatchOp, BatchOptions, BatchResult } from "./entries-batch.js";
export {
  AUTHORITY_RANK,
  cueList,
  DECLINED,
  MAX_ENTRY_CHARS,
  MAX_QUOTE_CHARS,
  mayOverride,
  normalizeQuote,
  relativeDateIssue,
  storedCues,
  validatePath,
} from "./entries-validate.js";

export class EntryStore {
  /** Set by the runtime: values derived from entries follow them, and `onChange` hears it (§2.2). */
  signals: Signals | null = null;

  constructor(private readonly ctx: StoreContext) {}

  async get(id: string): Promise<Entry | null> {
    return getEntry(this.ctx, id);
  }

  /** `extra` adds statements to the same batch, e.g. a watch's operational row (§3.7). */
  async add(
    input: NewEntry,
    actor: Actor,
    opts: { extra?: (entry: Entry) => Stmt[]; touches?: { user: string; key: string }[] } = {},
  ): Promise<Entry> {
    const at = this.ctx.now().toISOString();
    const entry = await withRule(this.ctx, await buildEntry(this.ctx, input, actor, at), actor);
    await validateEntry(this.ctx, entry, actor);
    const extra = opts.extra?.(entry) ?? [];
    await commitEntry(
      this.ctx,
      this.signals,
      [...insertEntryStmts(this.ctx, entry, actor), ...extra, ...(extra.length ? [CLEAR_GUARDS] : [])],
      entry,
      opts.touches,
    );
    return entry;
  }

  /**
   * Validates every operation, then commits all of them in one batch or none (I11). Problems
   * come back per operation, so a file write can annotate the line that failed (§5.2).
   */
  async applyBatch(ops: BatchOp[], actor: Actor, opts: BatchOptions = {}): Promise<BatchResult> {
    return applyEntryBatch(this.ctx, this.signals, ops, actor, opts);
  }

  /**
   * The user confirms a candidate rule (I14). One that replaces a confirmed rule
   * supersedes it in the same batch, so exactly one of the two binds at any time.
   */
  async confirmRule(id: string): Promise<Entry> {
    return withCasRetry(async () => {
      const e = await mustGetEntry(this.ctx, id);
      if (e.kind !== "instruction") throw new ValidationError([`${id} is a ${e.kind}, not an instruction`]);
      if (e.status !== "active")
        throw new ValidationError([`${id} is ${e.status}; only an active rule can be confirmed`]);
      if (e.ruleConfirmed === "user" && !e.replaces) return e;
      const actor: Actor = { author: "user" };
      const at = this.ctx.now().toISOString();
      const next = await editedEntry(this.ctx, { ...e, replaces: null }, {}, actor, at);
      const stmts: Stmt[] = [guard("entries", this.ctx.ns, id, e.version)];
      const old = e.replaces ? await this.get(e.replaces) : null;
      if (old?.status === "active") {
        const retired: Entry = {
          ...old,
          status: "superseded",
          supersededBy: id,
          version: old.version + 1,
          updatedAt: at,
        };
        stmts.push(
          guard("entries", this.ctx.ns, old.id, old.version),
          updateEntrySql(retired),
          snapshotStmt(this.ctx, retired, actor, at),
        );
      }
      await commitEntry(
        this.ctx,
        this.signals,
        [...stmts, updateEntrySql(next), snapshotStmt(this.ctx, next, actor, at), CLEAR_GUARDS],
        next,
        [],
        old ? [old.id] : [],
      );
      return next;
    });
  }

  /** Corrects a wrong fact in place: same id, next version, old text kept in history (§2.6). */
  async edit(
    id: string,
    patch: EntryPatch,
    actor: Actor,
    opts: { expectedVersion?: number; originMsgIds?: string[] } = {},
  ): Promise<Entry> {
    return casLoop(opts.expectedVersion, async () => {
      const current = await mustGetEntry(this.ctx, id);
      checkExpected(current, opts.expectedVersion);
      if (current.status !== "active")
        throw new ValidationError([`${id} is ${current.status}; only active entries can be edited`]);
      checkAuthority(actor, current, "edit");

      const at = this.ctx.now().toISOString();
      const next = await editedEntry(this.ctx, citing(current, opts.originMsgIds), patch, actor, at);
      await validateEntry(this.ctx, next, actor, current);
      return this.commitUpdate(current, next, actor, at);
    });
  }

  /**
   * Records that a fact changed: a new entry replaces the old one, which becomes
   * `superseded` and stays readable through history (§2.6). One-way (I12).
   */
  async supersede(
    oldId: string,
    input: Partial<NewEntry> & Pick<NewEntry, "content">,
    actor: Actor,
    opts: { expectedVersion?: number } = {},
  ): Promise<{ old: Entry; entry: Entry }> {
    return casLoop(opts.expectedVersion, async () => {
      const old = await mustGetEntry(this.ctx, oldId);
      checkExpected(old, opts.expectedVersion);
      const at = this.ctx.now().toISOString();
      const { entry, retired } = await buildSupersession(this.ctx, old, input, actor, at);
      await validateEntry(this.ctx, entry, actor);
      await commitEntry(
        this.ctx,
        this.signals,
        [
          ...(retired
            ? [
                guard("entries", this.ctx.ns, oldId, old.version),
                updateEntrySql(retired),
                snapshotStmt(this.ctx, retired, actor, at),
              ]
            : []),
          ...insertEntryStmts(this.ctx, entry, actor),
          CLEAR_GUARDS,
        ],
        entry,
        [],
        [oldId],
      );
      return { old: retired ?? old, entry };
    });
  }

  /** The system's way to remove a fact: a tombstone, content kept in history (I3). */
  async archive(id: string, reason: string, actor: Actor, opts: { expectedVersion?: number } = {}): Promise<Entry> {
    if (!reason.trim()) throw new ValidationError(["archive needs a reason"]);
    return casLoop(opts.expectedVersion, async () => {
      const current = await mustGetEntry(this.ctx, id);
      checkExpected(current, opts.expectedVersion);
      checkAuthority(actor, current, "archive");
      const at = this.ctx.now().toISOString();
      const next = archived(current, reason, actor, at);
      return this.commitUpdate(current, next, actor, at, [id]);
    });
  }

  private async commitUpdate(
    current: Entry,
    next: Entry,
    actor: Actor,
    at: string,
    removed: string[] = [],
  ): Promise<Entry> {
    await commitEntry(
      this.ctx,
      this.signals,
      [
        guard("entries", this.ctx.ns, current.id, current.version),
        updateEntrySql(next),
        snapshotStmt(this.ctx, next, actor, at),
        CLEAR_GUARDS,
      ],
      next,
      [],
      removed,
    );
    return next;
  }

  async history(id: string): Promise<EntryHistory> {
    const start = await mustGetEntry(this.ctx, id);

    const older: Entry[] = [];
    for (let cur: Entry | null = start; cur; ) {
      const { rows } = await this.ctx.db.execute(
        `SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.superseded_by = ? ORDER BY e.created_at LIMIT 1`,
        [this.ctx.ns, cur.id],
      );
      cur = rows[0] ? rowToEntry(rows[0]) : null;
      if (cur) older.unshift(cur);
    }
    const newer: Entry[] = [];
    const seen = new Set([start.id]);
    for (let cur = start; cur.supersededBy && !seen.has(cur.supersededBy); ) {
      const next = await this.get(cur.supersededBy);
      if (!next) break;
      seen.add(next.id);
      newer.push(next);
      cur = next;
    }

    const { rows } = await this.ctx.db.execute(
      "SELECT version, author, agent_id, created_at, content_json FROM history WHERE ns = ? AND table_name = 'entries' AND row_id = ? ORDER BY version",
      [this.ctx.ns, id],
    );
    const versions: EntryVersion[] = rows.map((r) => ({
      version: Number(r.version),
      author: r.author as Author,
      agentId: (r.agent_id as string | null) ?? null,
      createdAt: String(r.created_at),
      entry: JSON.parse(String(r.content_json)) as Entry,
    }));
    return { chain: [...older, start, ...newer], versions };
  }

  /**
   * Statements that move every entry of `from` to `into` (`users.merge`, §8). An active
   * entry `into` already holds word for word is archived as a duplicate, and the values
   * it justified point at the one that stays.
   */
  async mergeStmts(from: string, into: string, actor: Actor): Promise<Stmt[]> {
    const { ns } = this.ctx;
    const at = this.ctx.now().toISOString();
    const [{ rows }, { rows: kept }] = await Promise.all([
      this.ctx.db.execute(`SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.subject = ?`, [ns, from]),
      this.ctx.db.execute("SELECT id, content_hash FROM entries WHERE ns = ? AND subject = ? AND status = 'active'", [
        ns,
        into,
      ]),
    ]);
    const byHash = new Map(kept.map((r) => [String(r.content_hash), String(r.id)]));
    const stmts: Stmt[] = [];
    for (const e of rows.map(rowToEntry)) {
      const path = e.path === `peers/${from}.md` ? `peers/${into}.md` : e.path;
      let next: Entry = { ...e, user: into, path, version: e.version + 1 };
      const twin = e.status === "active" ? byHash.get(e.contentHash) : undefined;
      if (twin) {
        stmts.push({
          sql: "UPDATE signals SET source_entry_id = ? WHERE ns = ? AND source_entry_id = ? AND status IN ('provisional', 'active')",
          params: [twin, ns, e.id],
        });
        next = { ...archived(e, `same as ${twin} once ${from} merged into ${into}`, actor, at), user: into, path };
      }
      stmts.push(guard("entries", ns, e.id, e.version), updateEntrySql(next), snapshotStmt(this.ctx, next, actor, at));
    }
    return stmts;
  }
}

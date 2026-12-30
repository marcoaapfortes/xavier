import { ConflictError, NotFoundError, ValidationError } from "../core/errors.js";
import type { Actor } from "../core/types.js";
import type { Stmt } from "../storage/driver.js";
import type { StoreContext } from "../storage/entries.js";
import { compileSignalSchema } from "./signals-schema.js";
import {
  type CompiledSignal,
  CURRENT_SIGNALS,
  rowToSignal,
  type Signal,
  type SignalListener,
  type SignalSchema,
  type SignalWriteInput,
} from "./signals-types.js";
import { buildSignalClose, buildSignalWrite } from "./signals-write.js";

export {
  CONFIDENCE,
  confidenceValue,
  SIGNAL_STATUSES,
  type Signal,
  type SignalDef,
  type SignalListener,
  type SignalSchema,
  type SignalStatus,
  type SignalType,
  type StandardSchema,
} from "./signals-types.js";

export class Signals {
  private readonly defs: Map<string, CompiledSignal>;
  private readonly listeners = new Set<SignalListener>();

  constructor(
    private readonly ctx: StoreContext,
    schema: SignalSchema | undefined,
    readonly declared = schema !== undefined,
  ) {
    this.defs = compileSignalSchema(schema);
  }

  get keys(): string[] {
    return [...this.defs.keys()];
  }

  /** The schema as the models see it: one line per key (§7, `{{signals}}`). */
  describe(): string {
    if (!this.defs.size) return "none declared";
    return [...this.defs.values()].map((d) => `- ${d.key}: ${d.describe}`).join("\n");
  }

  /** The keys in a few words, for a tool description that is paid on every turn. */
  brief(): string {
    return [...this.defs.values()].map((d) => `${d.key} (${d.describe.split(" — ")[0] ?? ""})`).join(", ");
  }

  /** The value in its canonical form, or why it is not one. */
  async check(key: string, value: unknown): Promise<{ value: unknown } | { issue: string }> {
    const d = this.defs.get(key);
    if (!d) return { issue: `${key} is not a declared signal; declared: ${this.keys.join(", ") || "none"}` };
    if (value === null || value === undefined) return { issue: `${key} needs a value` };
    return d.check(value);
  }

  onChange(listener: SignalListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async current(subject: string, key: string): Promise<Signal | null> {
    const { rows } = await this.ctx.db.execute(
      `SELECT * FROM signals WHERE ns = ? AND subject = ? AND key = ? AND ${CURRENT_SIGNALS}`,
      [this.ctx.ns, subject, key],
    );
    return rows[0] ? rowToSignal(rows[0]) : null;
  }

  /** Current values, provisional ones included unless asked otherwise. */
  async get(subject: string, opts: { includeProvisional?: boolean } = {}): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const s of await this.list(subject)) {
      if (s.status === "provisional" && opts.includeProvisional === false) continue;
      out[s.key] = s.value;
    }
    return out;
  }

  /** Each current value with its status, confidence and source entry; `all` adds closed ones, newest first. */
  async list(subject: string, opts: { all?: boolean; key?: string } = {}): Promise<Signal[]> {
    const { rows } = await this.ctx.db.execute(
      `SELECT * FROM signals WHERE ns = ? AND subject = ? ${opts.all ? "" : `AND ${CURRENT_SIGNALS}`} ${opts.key ? "AND key = ?" : ""}
        ORDER BY key, valid_from DESC, rowid DESC`,
      [this.ctx.ns, subject, ...(opts.key ? [opts.key] : [])],
    );
    return rows.map(rowToSignal);
  }

  /** The values an entry justifies, current or not (§4.5). */
  async fromEntry(entryId: string): Promise<Signal[]> {
    const { rows } = await this.ctx.db.execute(
      "SELECT * FROM signals WHERE ns = ? AND source_entry_id = ? ORDER BY valid_from, id",
      [this.ctx.ns, entryId],
    );
    return rows.map(rowToSignal);
  }

  /**
   * Subjects whose current values match every key in `filter`. A list means any of its
   * values. This reads across subjects, so it is for the app's own server code (§11).
   */
  async query(
    filter: Record<string, unknown>,
    opts: { includeProvisional?: boolean; limit?: number } = {},
  ): Promise<string[]> {
    const keys = Object.keys(filter);
    if (!keys.length) throw new ValidationError(["query needs at least one key"]);
    const statusFor = (alias: string) =>
      opts.includeProvisional === false
        ? `${alias}.status IN ('provisional', 'active') AND ${alias}.status = 'active'`
        : `${alias}.status IN ('provisional', 'active')`;
    const parsed = await Promise.all(
      keys.map(async (key) => {
        const wanted = Array.isArray(filter[key]) ? (filter[key] as unknown[]) : [filter[key]];
        const checked = await Promise.all(wanted.map((v) => this.check(key, v)));
        const values = [
          ...new Set(
            checked.map((r) => {
              if ("issue" in r) throw new ValidationError([r.issue]);
              return JSON.stringify(r.value);
            }),
          ),
        ];
        return { key, valuesJson: JSON.stringify(values) };
      }),
    );
    const [first, ...rest] = parsed;
    if (!first) return [];
    const restClauses = rest.map(
      () =>
        `EXISTS (SELECT 1 FROM signals s WHERE s.ns = s0.ns AND s.subject = s0.subject AND s.key = ? AND s.value_json IN (SELECT value FROM json_each(?)) AND ${statusFor("s")})`,
    );
    const { rows } = await this.ctx.db.execute(
      `SELECT DISTINCT s0.subject
         FROM json_each(?) v
         CROSS JOIN signals s0 ON s0.ns = ? AND s0.key = ? AND s0.value_json = v.value AND ${statusFor("s0")}
        ${restClauses.length ? `WHERE ${restClauses.join(" AND ")}` : ""}
        ORDER BY s0.subject LIMIT ?`,
      [
        first.valuesJson,
        this.ctx.ns,
        first.key,
        ...rest.flatMap((p) => [p.key, p.valuesJson]),
        Math.min(opts.limit ?? 1000, 10_000),
      ],
    );
    return rows.map((r) => String(r.subject));
  }

  /**
   * The statements that make `value` the key's current value, replacing `current` (read by
   * the caller, and guarded so a concurrent change fails the batch).
   */
  write(w: SignalWriteInput, current: Signal | null): { stmts: Stmt[]; signal: Signal | null } {
    return buildSignalWrite(this.ctx, w, current);
  }

  /** Closes the key's current value without a replacement. */
  close(current: Signal, actor: Actor): Stmt[] {
    return buildSignalClose(this.ctx, current, actor);
  }

  /**
   * Call before committing a batch that may change these keys, or the values these entries
   * justify; call what it returns after the commit, and `onChange` hears what changed.
   */
  async track(pairs: { user: string; key: string }[], entryIds: string[] = []): Promise<() => Promise<void>> {
    if (!this.listeners.size || (!pairs.length && !entryIds.length)) return () => Promise.resolve();
    const all = new Map(pairs.map((p) => [`${p.user}\u0000${p.key}`, p]));
    if (entryIds.length) {
      const { rows } = await this.ctx.db.execute(
        `SELECT subject, key FROM signals WHERE ns = ? AND ${CURRENT_SIGNALS} AND source_entry_id IN (SELECT value FROM json_each(?))`,
        [this.ctx.ns, JSON.stringify(entryIds)],
      );
      for (const r of rows)
        all.set(`${String(r.subject)}\u0000${String(r.key)}`, { user: String(r.subject), key: String(r.key) });
    }
    const entries = [...all.entries()];
    const before = new Map(
      await Promise.all(
        entries.map(async ([k, p]) => {
          const s = await this.current(p.user, p.key);
          return [k, s ? JSON.stringify(s.value) : null] as const;
        }),
      ),
    );
    return async () => {
      const after = await Promise.all(entries.map(async ([k, p]) => ({ k, p, s: await this.current(p.user, p.key) })));
      for (const { k, p, s } of after) {
        if ((s ? JSON.stringify(s.value) : null) === before.get(k)) continue;
        for (const l of this.listeners) {
          try {
            l(p.user, p.key, s ? s.value : null, s);
          } catch {
            continue;
          }
        }
      }
    };
  }

  /** Runs a batch of signal statements and tells `onChange`. A failed guard is a conflict. */
  async commit(stmts: Stmt[], pairs: { user: string; key: string }[]): Promise<void> {
    const done = await this.track(pairs);
    try {
      await this.ctx.db.batch([...stmts, { sql: "DELETE FROM cas_guard" }]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/xavier_cas_conflict|signals_current/.test(message)) {
        throw new ConflictError("the signal changed while it was being written; read again");
      }
      throw err;
    }
    await done();
  }

  /** Closes values of keys the app no longer declares (§2.2): never silently orphaned. */
  async closeUndeclared(): Promise<number> {
    if (!this.declared) return 0;
    const { rows } = await this.ctx.db.execute(
      `SELECT COUNT(*) AS n FROM signals WHERE ns = ? AND ${CURRENT_SIGNALS} AND key NOT IN (SELECT value FROM json_each(?))`,
      [this.ctx.ns, JSON.stringify(this.keys)],
    );
    const n = Number(rows[0]?.n ?? 0);
    if (n) {
      await this.ctx.db.execute(
        `UPDATE signals SET status = 'superseded', valid_to = ?, version = version + 1 WHERE ns = ? AND ${CURRENT_SIGNALS} AND key NOT IN (SELECT value FROM json_each(?))`,
        [this.ctx.now().toISOString(), this.ctx.ns, JSON.stringify(this.keys)],
      );
    }
    return n;
  }

  /** Throws NotFoundError when the entry is not an active one of this subject. */
  async sourceFor(subject: string, entryId: string): Promise<void> {
    const { rows } = await this.ctx.db.execute("SELECT status FROM entries WHERE ns = ? AND id = ? AND subject = ?", [
      this.ctx.ns,
      entryId,
      subject,
    ]);
    if (!rows[0]) throw new NotFoundError(`entry ${entryId} for this subject`);
    if (rows[0].status !== "active")
      throw new ValidationError([`${entryId} is ${String(rows[0].status)}; a signal needs an active source entry`]);
  }
}

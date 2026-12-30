import { Signals } from "../pipeline/signals.js";
import type { Availability } from "../proactive/gate.js";
import { EntryStore, type StoreContext } from "../storage/entries.js";
import { ValidationError } from "./errors.js";
import type { ModelRequest, ModelUsage } from "./model.js";
import {
  hiddenLeadTools,
  type EventListener,
  type MemoryEvent,
  type ModelRole,
  type Resolved,
  type RuntimeOptions,
} from "./runtime-options.js";
import { skill, type SkillName } from "./skills.js";
import { estimateTokens } from "./util.js";

export {
  DEFAULT_BUDGETS,
  DEFAULT_SESSIONS,
  hiddenLeadTools,
  PROACTIVE_MODES,
  resolveOptions,
  type Attention,
  type Budgets,
  type EventListener,
  type Limits,
  type MemoryEvent,
  type ModelRole,
  type NotificationOptions,
  type Proactive,
  type Resolved,
  type RuntimeOptions,
  type SessionSettings,
} from "./runtime-options.js";

const MAINTAIN_EVERY_MS = 30_000;

/**
 * Shared machinery behind one `Memory`: the store, resolved options, events, background
 * work and model calls with their limits.
 */
export class Runtime {
  readonly store: EntryStore;
  readonly signals: Signals;
  private readonly listeners = new Set<EventListener>();
  private readonly pending = new Set<Promise<unknown>>();
  private lastMaintained = -Infinity;
  readonly availability: Availability | null;
  /** Set by `createMemory`: one bounded piece of due work. */
  maintenanceTask: (() => Promise<void>) | null = null;

  constructor(
    readonly ctx: StoreContext,
    readonly opts: Resolved,
    private readonly hooks: Pick<RuntimeOptions, "waitUntil" | "onError" | "availability" | "signals">,
  ) {
    this.store = new EntryStore(ctx);
    this.signals = new Signals(ctx, hooks.signals);
    this.store.signals = this.signals;
    this.availability = hooks.availability ?? null;
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: MemoryEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        this.reportError(err);
      }
    }
  }

  /** A failure the caller handled but the app should hear about: an `error` event and `onError`. */
  fail(role: string, error: unknown): void {
    this.emit({ type: "error", role, error });
    this.reportError(error);
  }

  /** Runs `work` without blocking the caller. Failures go to `onError` and an `error` event. */
  background(role: string, work: () => Promise<unknown>): void {
    const p: Promise<unknown> = Promise.resolve()
      .then(work)
      .catch((error: unknown) => {
        this.emit({ type: "error", role, error });
        this.reportError(error);
      })
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
    this.hooks.waitUntil?.(p);
  }

  /** Resolves once all background work started so far (and anything it started) is done. */
  async settle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  /** Lazy maintenance (§3.2): after a call, run one bounded piece of due work in the background. */
  maintain(): void {
    if (this.opts.maintenance !== "lazy" || !this.maintenanceTask) return;
    const now = this.ctx.now().getTime();
    if (now - this.lastMaintained < MAINTAIN_EVERY_MS) return;
    this.lastMaintained = now;
    const task = this.maintenanceTask;
    this.background("maintenance", task);
  }

  skill(name: SkillName, lead: { tools?: boolean; includeWrite?: boolean } = {}): string {
    return skill(name, this.opts.skills, {
      language: this.opts.language,
      memoryMdLimit: this.opts.budgets.memoryMd,
      journalDays: this.opts.journalDays,
      signals: this.signals.describe(),
      hiddenTools: name === "lead" ? hiddenLeadTools(this.opts, lead.includeWrite) : [],
      tools: lead.tools ?? true,
    });
  }

  /**
   * One model call with the role's limits applied. Returns `undefined` when a limit
   * postpones the work (§3.4): nothing is dropped, the caller leaves its cursor alone.
   */
  async callModel(
    role: ModelRole,
    req: ModelRequest,
    subject: string | null,
  ): Promise<{ output: unknown } | undefined> {
    const model = this.opts.models[role];
    if (!model) throw new ValidationError([`no model configured for ${role}`]);
    const day = this.ctx.now().toISOString().slice(0, 10);
    const tokensKey = `tokens:${this.ctx.ns}:${day}`;
    const callsKey = `calls:${this.ctx.ns}:${role}:${subject ?? ""}:${day}`;

    const { tokens, reviews } = this.opts.limits;
    if (tokens != null || (role === "reviewer" && reviews != null)) {
      const { rows } = await this.ctx.db.execute("SELECT key, value FROM xavier_meta WHERE key IN (?, ?)", [
        tokensKey,
        callsKey,
      ]);
      const counts = new Map(rows.map((r) => [String(r.key), Number(r.value)]));
      if (tokens != null && (counts.get(tokensKey) ?? 0) >= tokens) {
        this.emit({ type: "run", role, user: subject, status: "postponed", detail: "daily token limit reached" });
        return undefined;
      }
      if (role === "reviewer" && reviews != null && (counts.get(callsKey) ?? 0) >= reviews) {
        this.emit({ type: "run", role, user: subject, status: "postponed", detail: "daily review limit reached" });
        return undefined;
      }
    }

    const estimatedInput = estimateTokens(
      req.system + (req.schema ? JSON.stringify(req.schema) : "") + req.messages.map((m) => m.content).join("\n"),
    );
    let reported: ModelUsage | undefined;
    const enriched: ModelRequest = {
      ...req,
      cacheKey: req.cacheKey ?? `xavier:${this.ctx.ns}:${role}`,
      onUsage: (u) => {
        reported = u;
        req.onUsage?.(u);
      },
    };
    const started = Date.now();
    let output: unknown;
    let ok = false;
    try {
      output = await model.generate(enriched);
      ok = true;
    } finally {
      const serialized: string | undefined = ok
        ? typeof output === "string"
          ? output
          : JSON.stringify(output)
        : undefined;
      const inputTokens = reported?.inputTokens ?? estimatedInput;
      const outputTokens = reported?.outputTokens ?? (serialized ? estimateTokens(serialized) : 0);
      this.emit({
        type: "llm_call",
        role,
        model: model.id ?? "unknown",
        user: subject,
        inputTokens,
        outputTokens,
        ...(reported?.cacheReadTokens ? { cacheReadTokens: reported.cacheReadTokens } : {}),
        ...(reported?.cacheWriteTokens ? { cacheWriteTokens: reported.cacheWriteTokens } : {}),
        durationMs: Date.now() - started,
        ok,
      });
      await this.ctx.db.batch([bumpStmt(tokensKey, inputTokens + outputTokens), bumpStmt(callsKey, 1)]);
    }
    return { output };
  }

  /** Tokens spent outside `callModel`, e.g. by the app's wake agent, toward `limits.tokens`. */
  async addTokens(n: number): Promise<void> {
    if (n > 0) await this.bump(`tokens:${this.ctx.ns}:${this.ctx.now().toISOString().slice(0, 10)}`, Math.round(n));
  }

  /** Whether the daily token limit is spent (§3.4). */
  async tokensSpent(): Promise<boolean> {
    const { tokens } = this.opts.limits;
    return (
      tokens != null &&
      (await this.counter(`tokens:${this.ctx.ns}:${this.ctx.now().toISOString().slice(0, 10)}`)) >= tokens
    );
  }

  /** Daily usage counters in `xavier_meta`, for limits. */
  async counter(key: string): Promise<number> {
    const { rows } = await this.ctx.db.execute("SELECT value FROM xavier_meta WHERE key = ?", [key]);
    return rows[0] ? Number(rows[0].value) : 0;
  }

  async bump(key: string, by: number): Promise<void> {
    const stmt = bumpStmt(key, by);
    await this.ctx.db.execute(stmt.sql, stmt.params);
  }

  private reportError(err: unknown): void {
    if (this.hooks.onError) this.hooks.onError(err);
    else console.error("xavier:", err);
  }
}

function bumpStmt(key: string, by: number): { sql: string; params: unknown[] } {
  return {
    sql: "INSERT INTO xavier_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = CAST(xavier_meta.value AS INTEGER) + CAST(excluded.value AS INTEGER)",
    params: [key, String(by)],
  };
}

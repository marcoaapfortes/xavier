import type { Availability } from "../proactive/gate.js";
import type { SignalSchema } from "../pipeline/signals.js";
import type { Embedder } from "../recall/embed.js";
import { ValidationError } from "./errors.js";
import type { Model } from "./model.js";
import type { SkillOverrides } from "./skills.js";

/** Token budgets for what goes into a prompt (§4.1, §4.2, §3.6). */
export interface Budgets {
  /** `MEMORY.md` in the memory block. */
  memoryMd: number;
  /** The peer card. */
  peer: number;
  /** One `memory_search` result set. */
  search: number;
  /** The user's standing rules (I14). */
  rules: number;
  /** A subagent's `brief(task)`. */
  brief: number;
  /** The agent's own relationship file in its brief (§3.6). */
  relationship: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  memoryMd: 500,
  peer: 700,
  search: 800,
  rules: 150,
  brief: 300,
  relationship: 120,
};

export type ModelRole = "postTurn" | "reviewer" | "gardener";

/** What `onEvent` receives (§3.4): cost and quality, for the app's own logging. */
export type MemoryEvent =
  | {
      type: "llm_call";
      role: ModelRole;
      model: string;
      user: string | null;
      /** Provider-reported tokens when available, otherwise estimated as characters / 4. */
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      durationMs: number;
      ok: boolean;
    }
  | {
      type: "run";
      role: ModelRole | "maintenance" | "wake" | "notify";
      user: string | null;
      sessionId?: string;
      /** `postponed` means a limit or a missing piece stopped it; the work stays due (§3.4). */
      status: "ok" | "skipped" | "postponed" | "busy" | "failed";
      detail?: string;
    }
  | { type: "rejected"; role: ModelRole; user: string | null; issues: string[] }
  | { type: "quarantine"; sessionId: string; user: string }
  /** A job ran (§3.7). `status` is the wake result's, or why it did not run. */
  | {
      type: "wake";
      user: string;
      jobId: string;
      kind: string;
      status: "no_change" | "fired" | "resolved" | "failed" | "postponed" | "stopped" | "probed";
      detail?: string;
    }
  /** The notify gate decided (I19). */
  | {
      type: "notify";
      user: string;
      notificationId: string;
      jobIds: string[];
      status: "delivered" | "deferred" | "merged" | "suppressed";
      reason: string;
      at: string;
    }
  | { type: "error"; role: string; error: unknown };

export type EventListener = (event: MemoryEvent) => void;

/** Daily caps. Work over a cap is postponed to the next day, never dropped (§3.4). */
export interface Limits {
  /** Model tokens per day, across the whole app. */
  tokens?: number;
  /** Reviewer calls per day, for each user. */
  reviews?: number;
  /** Wake runs per day, for each user (§3.7). Probes do not count. Default 10. */
  wakes?: number;
}

interface NotifySettings {
  perDay: number;
  hours: { from: string; to: string };
  adaptHours: boolean;
  criticalPerDay: number;
  maxActiveWatches: number;
}

const DEFAULT_NOTIFY: NotifySettings = {
  perDay: 3,
  hours: { from: "09:00", to: "21:30" },
  adaptHours: true,
  criticalPerDay: 1,
  maxActiveWatches: 20,
};

export type Proactive = "off" | "explicit-only" | "implicit";
export const PROACTIVE_MODES: readonly Proactive[] = ["off", "explicit-only", "implicit"];

/**
 * §3.8: how the assistant attends to a subject. `ledger` (default) keeps the conservative
 * defaults. `personal` turns asides on, raises proactive to `implicit` unless the caller
 * set it, and adds the subject's notes, the assistant's own unresolved questions and a
 * habit that is due a break (§3.8) to the aside budgets.
 */
export type Attention = "ledger" | "personal";
const ATTENTION_MODES: readonly Attention[] = ["ledger", "personal"];

export interface NotificationOptions {
  /** Proactive messages per user per day; a digest counts once. Default 3. */
  perDay?: number;
  /** Local delivery hours, `HH:MM`, kept as given. Default 09:00–21:30, narrowed to when the user is active. */
  deliveryHours?: { from: string; to: string };
  /** Time-critical messages per user per day, on top of `perDay`. Default 1. */
  criticalPerDay?: number;
  /** Running watches per user. Default 20. */
  maxActiveWatches?: number;
}

export interface SessionSettings {
  /** A session is reviewable this long after its last message (§3.2). */
  idleMinutes: number;
  /** ...or once this many messages are unreviewed, even if it never goes idle. */
  reviewEveryMessages: number;
  /** Larger ranges are reviewed in chunks (I8). */
  reviewMaxMessages: number;
}

export const DEFAULT_SESSIONS: SessionSettings = { idleMinutes: 30, reviewEveryMessages: 40, reviewMaxMessages: 200 };

/** Options from §8 that step 2 uses; the rest arrive with their features. */
export interface RuntimeOptions {
  /**
   * Typed values the app queries (§2.2), derived from entries: `{ "dog.breed": ["husky", "poodle"],
   * "dog.age": "number" }`, or Standard Schema validators such as zod. Keys left out later are closed.
   */
  signals?: SignalSchema;
  skills?: SkillOverrides;
  models?: Partial<Record<ModelRole, Model>>;
  /**
   * §4.2: an embedding model, `{ id, dims, embed(texts) }`, adds a vector candidate list to
   * search. Off by default; entries are embedded in the background, never on a write.
   * `"local"` is `transformersEmbedder()`: bge-small in-process, loaded on the first embed
   * call. It needs the optional peer dependency `@huggingface/transformers`.
   */
  embed?: Embedder | "local";
  /** `tools` (default): the main model writes through tools. `post-turn`: one small-model call per turn (§3.1). */
  capture?: "tools" | "post-turn";
  /** `prefetch` adds search results for the user's message to the memory block (§4.1). */
  recall?: "inject" | "prefetch";
  budgets?: Partial<Budgets>;
  /** `lazy` (default): after a call, one bounded piece of due work runs in the background (§3.2). */
  maintenance?: "lazy" | "scheduled";
  /**
   * How long app events stay (§2.2). `tick` and lazy maintenance delete older rows.
   * Default 30, the same window as the journal the reviewer still reads.
   */
  eventRetentionDays?: number;
  limits?: Limits;
  sessions?: Partial<SessionSettings>;
  /** The namespace's canonical language for entries (§2.1). */
  language?: string;
  /**
   * §3.7. `explicit-only` (default): only what the user asked for. `implicit`: also what the
   * reviewer infers they are waiting on. `off`: nothing runs.
   */
  proactive?: Proactive;
  notifications?: NotificationOptions;
  /** "Is the user busy?" from the app's calendar or presence; a message waits until they are free. */
  availability?: Availability;
  /** The association check (§3.8): an open loop the user's message brings to mind joins the turn as an aside. Default on. */
  asides?: boolean;
  /** §3.8: `ledger` (default) keeps the conservative defaults; `personal` adds the assistant's own attention. */
  attention?: Attention;
  /** Keeps background work alive after the response, e.g. a Worker's `ctx.waitUntil`. */
  waitUntil?: (work: Promise<unknown>) => void;
  /** Called when background work fails. Defaults to `console.error`. */
  onError?: (err: unknown) => void;
}

export interface Resolved {
  skills: SkillOverrides;
  models: Partial<Record<ModelRole, Model>>;
  capture: "tools" | "post-turn";
  recall: "inject" | "prefetch";
  budgets: Budgets;
  maintenance: "lazy" | "scheduled";
  limits: Limits;
  sessions: SessionSettings;
  language: string;
  proactive: Proactive;
  notifications: NotifySettings;
  asides: boolean;
  attention: Attention;
  journalDays: number;
  eventRetentionDays: number;
}

export function resolveOptions(o: RuntimeOptions): Resolved {
  const attention: Attention = o.attention ?? "ledger";
  const r: Resolved = {
    skills: o.skills ?? {},
    models: { ...o.models },
    capture: o.capture ?? "tools",
    recall: o.recall ?? "inject",
    budgets: { ...DEFAULT_BUDGETS, ...definedOnly(o.budgets ?? {}) },
    maintenance: o.maintenance ?? "lazy",
    limits: o.limits ?? {},
    sessions: { ...DEFAULT_SESSIONS, ...definedOnly(o.sessions ?? {}) },
    language: o.language ?? "en",
    proactive: o.proactive ?? (attention === "personal" ? "implicit" : "explicit-only"),
    notifications: {
      perDay: o.notifications?.perDay ?? DEFAULT_NOTIFY.perDay,
      hours: o.notifications?.deliveryHours ?? DEFAULT_NOTIFY.hours,
      adaptHours: !o.notifications?.deliveryHours,
      criticalPerDay: o.notifications?.criticalPerDay ?? DEFAULT_NOTIFY.criticalPerDay,
      maxActiveWatches: o.notifications?.maxActiveWatches ?? DEFAULT_NOTIFY.maxActiveWatches,
    },
    asides: attention === "personal" ? true : (o.asides ?? true),
    attention,
    journalDays: 30,
    eventRetentionDays: o.eventRetentionDays ?? 30,
  };
  const issues: string[] = [];
  if (r.capture === "post-turn" && !r.models.postTurn) issues.push('capture: "post-turn" needs models.postTurn');
  if (!["tools", "post-turn"].includes(r.capture)) issues.push(`unknown capture mode: ${r.capture}`);
  if (!["inject", "prefetch"].includes(r.recall)) issues.push(`unknown recall mode: ${r.recall}`);
  if (!["lazy", "scheduled"].includes(r.maintenance)) issues.push(`unknown maintenance mode: ${r.maintenance}`);
  for (const [k, v] of Object.entries(r.budgets)) if (!(v > 0)) issues.push(`budgets.${k} must be positive`);
  if (!Number.isInteger(r.eventRetentionDays) || r.eventRetentionDays < 1)
    issues.push("eventRetentionDays must be a positive whole number");
  if (!PROACTIVE_MODES.includes(r.proactive)) issues.push(`unknown proactive mode: ${r.proactive}`);
  if (!ATTENTION_MODES.includes(r.attention)) issues.push(`unknown attention: ${r.attention}`);
  const n = r.notifications;
  for (const k of ["perDay", "criticalPerDay", "maxActiveWatches"] as const) {
    if (!Number.isInteger(n[k]) || n[k] < 0) issues.push(`notifications.${k} must be a whole number`);
  }
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hhmm.test(n.hours.from) || !hhmm.test(n.hours.to) || n.hours.from >= n.hours.to) {
    issues.push("notifications.deliveryHours is {from, to} in HH:MM, from before to");
  }
  if (issues.length) throw new ValidationError(issues);
  return r;
}

/**
 * Lead tools these options leave out; the built-in lead skill drops the lines that name them.
 * `includeWrite` keeps `memory_write` whatever the capture mode.
 */
export function hiddenLeadTools(o: Pick<Resolved, "attention" | "capture">, includeWrite = false): string[] {
  return [
    ...(o.attention === "personal" ? [] : ["memory_relationship"]),
    ...(o.capture === "post-turn" && !includeWrite ? ["memory_write"] : []),
  ];
}

function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

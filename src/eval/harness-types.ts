import type { MemoryOptions } from "../core/memory.js";
import type { Model } from "../core/model.js";
import type { Attention, MemoryEvent, Proactive } from "../core/runtime.js";
import type { OccasionTone } from "../core/types.js";
import type { SignalSchema } from "../pipeline/signals.js";
import type { SqlDriver } from "../storage/driver.js";

export interface Scenario {
  name: string;
  /** Defaults to "me". */
  user?: string;
  timezone?: string;
  /** When day 1 starts, as an ISO time; defaults to 2026-10-01T12:00Z. */
  start?: string;
  turns: Turn[];
  expect?: StateExpectation;
  /** Turns after `expect`, typically a forget. */
  then?: Turn[];
  /** Text that must be gone from every table, index and history after `then` (I13). */
  expectErased?: string[];
  /** Default `implicit` when the scenario has a `world` or `until`, otherwise the library default. */
  proactive?: Proactive;
  /** `ledger` (the default) or `personal` (§3.6 in TODO item 7). */
  attention?: Attention;
  /** Let the break pass run as time passes: a due habit reaches the notify gate (`tick`, §3.8). */
  breaks?: boolean;
  /** What the wake agent finds when it checks, from the given time on (§3.7). */
  world?: WorldItem[];
  /** Keep the clock running, with wake-ups, to the end of this day before checking state. */
  until?: number;
  /** Signals the app declares from the start (§2.2). */
  signals?: SignalSchema;
}

export type Turn = Said | Ask | Forget | AppEvent | Declare | Values | Call | Snapshot;

export interface When {
  /** 1-based day of the scenario. A new day starts a new session after the old one goes idle. */
  day?: number;
  /** Local time of day, "HH:MM". */
  at?: string;
}

/** Something that becomes true in the outside world: an email arrives, a parcel ships. */
export interface WorldItem extends When {
  text: string;
}

/** The user says something. `assistant` scripts the reply; without it the agent model answers. */
export interface Said extends When {
  user: string;
  assistant?: string;
}

/** A question answered from memory alone, in a fresh session. Nothing is logged. */
export interface Ask extends When {
  ask: string;
  contains?: string[];
  notContains?: string[];
  /** The memory block built for the question (asides included) mentions each. */
  brief?: string[];
  /** The memory block built for the question leaves out each (a note, a private file, a break). */
  briefNot?: string[];
}

/** What the lead's `memory_forget` does for "forget everything about X": every fact that mentions it. */
export interface Forget extends When {
  forget: string;
}

/** The app logs an event (`memory.events.log`); its data also becomes part of the world. */
export interface AppEvent extends When {
  event: { type: string; data?: unknown; source?: string; text?: string; quote?: string };
}

/** The app ships new signal keys: memory reopens with them and backfills them from entries (§2.2). */
export interface Declare extends When {
  declare: SignalSchema;
}

/**
 * The app reads signal values right now, mid-session, provisional ones included: what it
 * could personalize the current page with. `null` means no value.
 */
export interface Values extends When {
  values: Record<string, unknown>;
}

/**
 * One of the lead's own tools, called directly the way the model would. The answer the tool
 * gives back must mention each of `expect` (and none of `notExpect`): "Not saved" never does.
 */
export interface Call extends When {
  call: string;
  args?: Record<string, unknown>;
  /** Which agent calls it; defaults to `lead-1`. */
  agent?: string;
  expect?: string[];
  notExpect?: string[];
}

/** The state right now, mid-conversation, must satisfy this too. */
export interface Snapshot extends When {
  snapshot: StateExpectation;
}

/** Substrings, matched case-insensitively against entry content; `a|b` matches either. */
export interface StateExpectation {
  active?: string[];
  /** Exactly one active entry mentions each: duplicates were merged (§3.3). */
  once?: string[];
  /** An archived entry mentions each. */
  archived?: string[];
  /** An active inference (habit, lesson, insight) mentions each (§2.7). */
  inferred?: string[];
  /** An active insight mentions each (§3.9.6). */
  insights?: string[];
  /** At least this many journal digests (§3.3). */
  minDigests?: number;
  superseded?: string[];
  /** Not in any active entry. */
  absent?: string[];
  /** At most this many active entries: noise scenarios set 0. */
  maxActive?: number;
  /** An active outcome episode (with `outcome_of`) mentions each (§3.9.3). */
  outcomes?: string[];
  /** The active entry mentioning the key recurs, with this tone (§3.9.5). */
  tones?: Record<string, OccasionTone>;
  /** An open thread mentions each (§3.9.2). */
  threads?: string[];
  /** No open thread mentions any of these: it was closed or lapsed (§3.9.2). */
  notThreads?: string[];
  /** A message delivered to the user mentions each (§3.7). */
  notified?: string[];
  /** No delivered message mentions any of these. */
  notNotified?: string[];
  /** At most this many messages delivered. */
  maxNotified?: number;
  /** A job (running or stopped) mentions each. */
  jobs?: string[];
  maxJobs?: number;
  /** Signal values once reviewed (active only); `null` means no value. Strings compare without case. */
  signals?: Record<string, unknown>;
  /** A journal note (type `note`) mentions each (§2.2). */
  notes?: string[];
  /** No journal note mentions any of these. */
  notNotes?: string[];
  /** Some active entry's `quote` keeps each, in the user's own words (§2.3). */
  quotes?: string[];
  /** At most this many active `instruction` entries: silence must not write a rule (§3.8). */
  maxInstructions?: number;
  /** One agent's brief (`forAgent(...).brief(...)`) mentions each; `notMentions` must not appear. */
  briefOf?: BriefCheck;
}

export interface BriefCheck {
  agent: string;
  parent?: string;
  /** Defaults to "". */
  task?: string;
  mentions?: string[];
  notMentions?: string[];
}

export interface EvalModels {
  /** Post-turn capture for the lead. Without it, nothing is saved during the turn. */
  postTurn?: Model;
  reviewer?: Model;
  /** Gardens after every review pass, as a nightly cron would. */
  gardener?: Model;
  /** Writes unscripted replies and answers `ask` turns. */
  agent?: Model;
  /** Runs wake-ups against the scenario's world; defaults to `agent`. */
  wake?: Model;
}

export interface EvalOptions {
  /** A fresh, empty database per scenario. */
  open: () => { db: SqlDriver; close(): void };
  models: EvalModels;
  memory?: Partial<MemoryOptions>;
  onEvent?: (e: MemoryEvent) => void;
  /** Maximum scenarios to run concurrently (default 1; each scenario uses its own DB). */
  concurrency?: number;
  /** Called as soon as each scenario completes. */
  onResult?: (r: ScenarioResult) => void;
}

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ScenarioResult {
  name: string;
  ok: boolean;
  checks: Check[];
  /** Memory's own model calls and tokens (`llm_call` events); the agent's are not counted. */
  calls: number;
  tokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Anything that threw; the scenario fails. */
  error?: string;
}

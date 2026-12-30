import type { Sessions } from "../agent/sessions.js";
import type { Runtime } from "../core/runtime.js";
import type { Action } from "./gate.js";
import type { Job, JobRow } from "./jobs.js";

export const WAKE_STATUSES = ["no_change", "fired", "resolved"] as const;

/** What the app's agent returns from a wake run (§3.7). */
export interface TaskResult {
  /** `no_change`: nothing new. `fired`: tell the user. `resolved`: the wait is over (with a message, or silently). */
  status: (typeof WAKE_STATUSES)[number];
  /** Where the check got to, so the next run skips what was already seen. */
  watermark?: string;
  /** One line, for a digest and the job's last result. */
  summary?: string;
  message?: string;
  /** The thing that happened ("email:msg-123"): two jobs raising one event send one message. */
  eventKey?: string;
  /** Choices to offer. Nothing runs until the user picks one. */
  actions?: Action[];
  /** What the run cost, toward `limits.tokens`. */
  usage?: { inputTokens?: number; outputTokens?: number };
}

/** `TaskResult` as a JSON schema, for agents that return structured output. */
export const WAKE_RESULT_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: [...WAKE_STATUSES] },
    watermark: { type: "string" },
    summary: { type: "string", description: "One line, for a digest." },
    message: { type: "string", description: "For the user. Required when fired." },
    eventKey: { type: "string", description: "Names the thing that happened, like an email id." },
    actions: {
      type: "array",
      maxItems: 4,
      items: { type: "object", properties: { label: { type: "string" }, payload: {} }, required: ["label"] },
    },
  },
  required: ["status"],
} as const;

/** An app event that woke a job early (`events.log`). */
export interface AppEvent {
  id: string;
  user: string;
  type: string;
  data: unknown;
  at: string;
}

/**
 * What `events.log` accepts. `source`, `text` and `quote` are a witnessed moment
 * (a screen, a mail, a calendar, a file). They are stored inside `data_json`, not as a fact.
 */
export interface LoggedEvent {
  type: string;
  data?: unknown;
  id?: string;
  at?: string;
  /** Where the host saw it. `screen`, `mail`, `calendar`, `files`, or the host's own name. */
  source?: string;
  /** What was seen, at most 1000 characters. */
  text?: string;
  /** A short excerpt in the original words, at most 200 characters. */
  quote?: string;
}

/** What the wake agent gets: the skill for its system prompt, and the run's prompt. */
export interface DueTask {
  job: Job;
  /** The wake skill, with the app's overrides. */
  skill: string;
  /** The job, its state, any event or probe data, and the memory brief. */
  prompt: string;
  brief: string;
  /** For a reminder that already spoke: which follow-up this is. */
  followup: { number: number; of: number; last: boolean } | null;
  event: AppEvent | null;
  probe: unknown;
}

/** A queued task with the token needed to complete this specific claim. */
export interface ClaimedTask extends DueTask {
  leaseToken: string;
}

export type TaskDueHandler = (req: DueTask) => Promise<TaskResult>;

/** A cheap check with no model, registered by tool name: only `changed: true` wakes the agent. */
export interface ProbeResult {
  changed: boolean;
  watermark?: string;
  data?: unknown;
}
export type Probe = (job: Job) => Promise<ProbeResult>;

export interface TaskRun {
  /** Jobs that ran or were stopped. */
  checked: number;
  fired: number;
  resolved: number;
  postponed: number;
  /** Messages delivered, digests counting once. */
  delivered: number;
}

export const DEFAULT_WAKES_PER_DAY = 10;

export interface WakeupDeps {
  rt: Runtime;
  sessions: Sessions;
}

export interface LeasedJob {
  job: JobRow;
  owner: string;
}

export interface Prepared extends LeasedJob {
  request: DueTask;
}

import type { AgentMemory, AgentOptions } from "../agent/agents.js";
import type { LoggedMessage, LogMessage, Message, ReviewResult } from "../agent/sessions.js";
import type { BackfillResult } from "../pipeline/backfill.js";
import type { TidyOptions, TidyResult } from "../pipeline/gardener.js";
import type { Signal, SignalListener } from "../pipeline/signals.js";
import type { Notification, NotificationStatus, NotificationHandler } from "../proactive/gate.js";
import type { Job, NewJob } from "../proactive/jobs.js";
import type { ClaimedTask, LoggedEvent, Probe, TaskDueHandler, TaskResult, TaskRun } from "../proactive/wakeups.js";
import type { InstructionParts, InstructionsOptions, Occasion } from "../recall/instructions.js";
import type { RecallOptions } from "../recall/recall.js";
import type { PathOptions, WriteResult } from "../recall/render.js";
import type { BrowseOptions, Item, Page, Stats, SubjectSummary } from "../storage/data.js";
import type { SqlDriver } from "../storage/driver.js";
import type { ForgetResult } from "../storage/forget.js";
import type { MigrateResult } from "../storage/migrate.js";
import type { MergeResult, Subject } from "../storage/subjects.js";
import type { Model } from "./model.js";
import type { EventListener, RuntimeOptions } from "./runtime.js";
import type {
  Actor,
  Chapter,
  Cues,
  Entry,
  EntryHistory,
  EntryPatch,
  ErasureReceipt,
  NewEntry,
  OccasionTone,
  RecallResult,
  RequestedVia,
} from "./types.js";

export interface MemoryOptions extends RuntimeOptions {
  db: SqlDriver;
  /** Isolates one app's or tenant's memory inside a shared database. */
  ns?: string;
  /**
   * Creates and upgrades the tables on first use. Default: true. Pass false to run
   * `migrate()` yourself at deploy, for instance when old and new versions overlap: an old
   * one refuses a database the new one has upgraded.
   */
  autoMigrate?: boolean;
  /** IANA zone for subjects with none of their own (`users.set`). Default: UTC. */
  timezone?: string;
  /** Clock, injectable for tests and evals. */
  now?: () => Date;
  /**
   * Keys the HMACs that forgetting leaves behind: the subject in erasure receipts and the
   * redacted messages integrations filter out (§6). Pass one from your secret store;
   * without it Xavier generates one and keeps it in the database, which still keeps text
   * out of those rows but lets anyone with the file test guesses.
   */
  secret?: string;
}

export type ForgetListener = (receipt: ErasureReceipt, entryIds: string[]) => Promise<void> | void;

export interface Explanation {
  entry: Entry;
  history: EntryHistory;
  /** The app values this entry justifies, current or closed (§2.2). */
  signals: Signal[];
  /** The messages the entry was drawn from, where they still exist. */
  origin: Message[];
  /** The same, as text for a model or a person (§4.5). */
  text: string;
}

/** What is known about one subject, as entries, for an app to show or use (§5.4). */
export interface Profile {
  /** Who they are: identity, attributes, people, preferences, and rules they have not confirmed. */
  static: Entry[];
  /** What is going on now: states, commitments, goals and watches. */
  dynamic: Entry[];
  /** Their confirmed standing rules (I14). */
  rules: Entry[];
  /** The current chapter of their life, if one is open (§3.10). */
  chapter: Chapter | null;
}

export interface TickResult {
  reviews: ReviewResult[];
  tidies: TidyResult[];
  tasks: TaskRun;
  /** Entries given a vector this pass (with `embed` set). */
  embedded: number;
  /** Habit breaks submitted to the notify gate this pass (§3.8). */
  breaks: number;
}

export interface Memory {
  readonly namespace: string;
  /** Applies pending schema migrations (§5). Runs by itself on first use unless `autoMigrate` is false. */
  migrate(): Promise<MigrateResult>;
  /** The model for the reviewer and the gardener where `models` names none. The first one given stays. */
  useModel(model: Model): void;
  users: {
    get(id: string): Promise<Subject>;
    /** The timezone resolves "yesterday" and dates the journal (§2.1). */
    set(id: string, settings: { timezone?: string; locale?: string }): Promise<Subject>;
    /**
     * Moves everything about `from` to `into` in one batch: an anonymous visitor signs up
     * (§8). Later writes for `from` land on `into`. The author defaults to the app.
     */
    merge(from: string, into: string, opts?: { actor?: Actor }): Promise<MergeResult>;
    /** Every subject with memory, in id order, for an admin console (§5.4). */
    list(opts?: { query?: string; cursor?: string | null; limit?: number }): Promise<Page<SubjectSummary>>;
  };
  /** Entries as display-ready items, newest first, filtered and paged (§5.4). */
  browse(opts?: BrowseOptions): Promise<Page<Item>>;
  /** Counts for a dashboard: one subject, or the namespace with no subject (§5.4). */
  stats(opts?: { user?: string | null }): Promise<Stats>;
  /** The files of the subject's Markdown view that have something in them. */
  paths(user: string): Promise<string[]>;
  /** Every file of the subject's Markdown view, for a download or a mirror (§5). */
  export(opts: { user: string }): Promise<{ path: string; content: string }[]>;
  /**
   * The subject's profile in one call: at most `PEER_CARD_MAX` facts, best first, plus their
   * confirmed rules and current chapter. The entries behind the memory block's profile (§4.1).
   */
  profile(user: string): Promise<Profile>;
  /** Typed values the app declared, derived from entries (§2.2). */
  signals: {
    /** Current values; provisional ones too unless `includeProvisional: false`. */
    get(user: string, opts?: { includeProvisional?: boolean }): Promise<Record<string, unknown>>;
    /** Each value with its status, confidence and source entry; `all` adds closed ones. */
    list(user: string, opts?: { all?: boolean; key?: string }): Promise<Signal[]>;
    /** Subjects whose values match every key; a list means any of its values. Server-side only (§11). */
    query(filter: Record<string, unknown>, opts?: { includeProvisional?: boolean; limit?: number }): Promise<string[]>;
    /**
     * A value set by hand, by default as the user: it outranks every model (I5) and leaves a
     * note so the next review brings the narrative in line. Needs `sourceEntryId` when the
     * key has no value yet.
     */
    set(user: string, key: string, value: unknown, opts?: { actor?: Actor; sourceEntryId?: string }): Promise<Signal>;
    /** Called after each commit that changes a value, with `null` once it closed. */
    onChange(listener: SignalListener): () => void;
    /** Derives a key added later from existing entries, `limit` subjects per call (default 50). */
    backfill(key: string, opts?: { limit?: number }): Promise<BackfillResult>;
  };
  /** The lead skill, the user's rules and the memory block: every integration puts this in the system prompt (§4.1, I9). */
  prompt(opts: InstructionsOptions): Promise<string>;
  /** The same, split into the fixed skill and the changing memory, so the skill can be cached (§3.1). */
  promptParts(opts: InstructionsOptions): Promise<InstructionParts>;
  rules: {
    /** Binding rules, and candidates the user has not confirmed (I14). */
    list(user: string): Promise<{ binding: Entry[]; candidates: Entry[] }>;
    /** The user confirms a candidate: from now on it binds every agent (I14, I16). */
    confirm(id: string): Promise<Entry>;
    /** The user rejects a candidate: it is archived and never binds. */
    reject(id: string): Promise<Entry>;
  };
  recall(query: string, opts?: RecallOptions): Promise<RecallResult[]>;
  /**
   * Recurring dates coming up within `days` (default 30), soonest first (§3.9.5). `never`
   * occasions (a loss, a diagnosis) are left out unless asked for by tone.
   */
  upcoming(user: string, opts?: { days?: number; tones?: OccasionTone[] }): Promise<Occasion[]>;
  /** Renders a path in the §5.2 bullet format. */
  read(path: string, opts?: PathOptions): Promise<string>;
  history(id: string): Promise<EntryHistory>;
  /** How an entry came to be: source messages, quote, versions and supersession (§4.5). */
  explain(id: string): Promise<Explanation>;
  /** A journal note for the reviewer to weigh: something worth keeping that is not yet a clean fact (§2.3). */
  note(
    text: string,
    opts: { user: string; actor?: Actor; sessionId?: string | null; cues?: Cues },
  ): Promise<{ id: string }>;
  /** Diffs an edited file back into entries, all or nothing (I11). The author defaults to the user. */
  importFile(path: string, content: string, opts?: PathOptions & { actor?: Actor }): Promise<WriteResult>;
  facts: {
    get(id: string): Promise<Entry | null>;
    add(input: NewEntry, actor: Actor): Promise<Entry>;
    edit(id: string, patch: EntryPatch, actor: Actor, opts?: { expectedVersion?: number }): Promise<Entry>;
    replace(
      oldId: string,
      input: Partial<NewEntry> & Pick<NewEntry, "content">,
      actor: Actor,
      opts?: { expectedVersion?: number },
    ): Promise<{ old: Entry; entry: Entry }>;
    archive(id: string, reason: string, actor: Actor, opts?: { expectedVersion?: number }): Promise<Entry>;
  };
  sessions: {
    /** Logs one message. Without a session id, the subject's current 4-hour window is used (§3.2). */
    log(sessionId: string | null | undefined, message: LogMessage): Promise<LoggedMessage>;
    messages(sessionId: string, opts?: { limit?: number }): Promise<Message[]>;
    /** The conversation is over: review it now rather than after it goes idle. */
    end(sessionId: string): Promise<void>;
    /**
     * For each text, whether it is a message a forget redacted. The app's own copy of the
     * conversation still holds the original; integrations drop these before resending (§6.2).
     */
    forgotten(user: string, texts: string[]): Promise<boolean[]>;
    /** Lets a quarantined session be reviewed again, after a person has looked at it (§3.5). */
    retry(sessionId: string): Promise<void>;
  };
  /** Reviews every unreviewed message of a session now. Call it right before compacting an agent's context (§3.2). */
  review(sessionId: string): Promise<ReviewResult>;
  /** Reviews up to `limit` sessions that are due. For cron (§3.2). */
  review(opts?: { limit?: number }): Promise<ReviewResult[]>;
  /** Tidies up to `limit` users with changed facts, old journal notes or expired facts: merges duplicates, archives what is stale (§3.3). */
  tidy(opts?: TidyOptions): Promise<TidyResult[]>;
  /**
   * One bounded maintenance pass for cron or an alarm: events past `eventRetentionDays`,
   * then due reviews, then settled tidying (with a gardener model), then due tasks and
   * notifications (§3.7), then up to `embeds` entries embedded (with `embed`, default 256).
   * Call `next()` for the next one.
   */
  tick(opts?: {
    reviews?: number;
    tidies?: number;
    tasks?: number;
    embeds?: number;
    breaks?: number;
  }): Promise<TickResult>;
  /** When `tick` next has work: a review, a tidy, a task or an entry to embed. `null` when nothing is scheduled. */
  next(): Promise<Date | null>;
  /** The review queue for inferences: what was deduced but never said (§2.7). */
  inferences: {
    list(user: string, opts?: { limit?: number }): Promise<Entry[]>;
    /** Right: it becomes explicit. The actor defaults to the user. */
    confirm(id: string, opts?: { actor?: Actor }): Promise<Entry>;
    /** Wrong: archived as `declined`; the same premises never produce it again. */
    reject(id: string, opts?: { actor?: Actor }): Promise<Entry>;
  };
  /** Tools and a brief for one agent, bound to one subject and scope (§3.6). */
  forAgent(opts: AgentOptions): AgentMemory;
  /** Hard-deletes one fact and what was built on it, or everything about a subject (§6). */
  forget(target: string | { user: string }, opts?: { requestedVia?: RequestedVia }): Promise<ForgetResult>;
  erasures(): Promise<ErasureReceipt[]>;
  /** Called after every forget commits, so the app can delete its own copies (§6.3). */
  onForget(listener: ForgetListener): () => void;
  /** Tasks (§3.7): waits, routines and reminders, plus the promises and dates that start their own. */
  tasks: {
    list(user: string, opts?: { all?: boolean }): Promise<Job[]>;
    get(id: string): Promise<Job | null>;
    /** The author defaults to the app; pass the user's actor when they set it up themselves. */
    create(user: string, job: NewJob, opts?: { actor?: Actor; originMsgIds?: string[] }): Promise<Job>;
    cancel(id: string): Promise<Job>;
    /** Moves the next run without using the follow-up budget. `YYYY-MM-DD` means 09:00 that day. */
    snooze(id: string, until: string): Promise<Job>;
    /** Runs due tasks with `onTaskDue` and delivers with `onNotification`. `tick` does this and more. */
    run(opts?: { limit?: number }): Promise<TaskRun>;
    /** Leases due tasks for an agent that runs elsewhere; answer each with `complete`. */
    claimDue(opts?: { limit?: number }): Promise<ClaimedTask[]>;
    /** Pass the original claim's leaseToken. Expired and replaced claims are rejected. */
    complete(jobId: string, result: TaskResult, leaseToken: string): Promise<Job>;
    /** When the next task or notification is due. */
    next(): Promise<Date | null>;
  };
  /** A cheap check for tasks whose hint names `tool`: only `changed: true` wakes the agent (§3.7). */
  addCheck(tool: string, check: Probe): () => void;
  /**
   * The agent that runs a due task. Without one, tasks wait. With `standIn`, tasks and messages asked
   * for in another app's conversation wait two minutes for that app to take them. With `user`, only that
   * user's tasks run here.
   */
  onTaskDue(handler: TaskDueHandler, opts?: { standIn?: boolean; user?: string }): () => void;
  /**
   * Delivers a notification the notify gate let through. Without one, notifications wait. With `user`,
   * only that user's are delivered; everyone else's wait for an app that serves them.
   */
  onNotification(handler: NotificationHandler, opts?: { user?: string }): () => void;
  notifications: {
    /** Delivers what is due without running tasks. */
    deliver(opts?: { limit?: number }): Promise<number>;
    /** The gate's log, newest first: what was sent, deferred, merged or suppressed. */
    list(user: string, opts?: { status?: NotificationStatus; limit?: number }): Promise<Notification[]>;
    opened(id: string): Promise<void>;
    feedback(id: string, value: "useful" | "not_for_me" | "snooze" | "stop"): Promise<void>;
  };
  events: {
    /** An app event (an email arrived) or a witnessed moment (`source`, `text`, `quote`). Matching jobs run on the next pass. */
    log(user: string, event: LoggedEvent): Promise<{ id: string; jobIds: string[] }>;
  };
  /** LLM calls, runs, rejections and errors (§3.4). */
  onEvent(listener: EventListener): () => void;
  /** Resolves once background work started so far has finished: post-turn capture, lazy maintenance, telemetry. */
  idle(): Promise<void>;
}

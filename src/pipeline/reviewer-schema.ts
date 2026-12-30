import { OCCASION_TONES, TRIGGERS, VALENCES, type Actor, type Kind } from "../core/types.js";
import type { Stmt } from "../storage/driver.js";
import type { BatchOp } from "../storage/entries.js";
import { CUES_SCHEMA, VERSION_SCHEMA } from "./shared.js";

/** What the reviewer may add: everything the lead may, which later steps extend (§10). */
export const REVIEWER_KINDS = [
  "identity",
  "attribute",
  "relationship",
  "instruction",
  "preference",
  "state",
  "commitment",
  "goal",
  "episode",
] as const satisfies readonly Kind[];

export const REVIEW_MAX_OPS = 60;
export const STATE_DAYS = 61;
/** §3.9.2: an open thread is offered within this many days, then lapses. */
export const OPEN_THREAD_DAYS = 14;
export const MAX_THREAD_CHARS = 200;
export const ONE_EVENT = "one event is not a signal";
export const REVIEWER: Actor = { author: "reviewer", agentId: "reviewer" };
export const TONES = ["sensitive", "calm"] as const;
export const THREAD_CLOSINGS = ["resumed", "finished", "declined"] as const;
export const THREAD_HOLDERS = ["user", "agent"] as const;

const DATE = {
  type: "string",
  description: "YYYY-MM-DD, resolved against the message's date; YYYY-MM-DD HH:MM when a time was said.",
} as const;

const FROM = {
  type: "array",
  items: { type: "string" },
  description: 'The messages this comes from, as refs: ["m3"].',
} as const;

export const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    ops: {
      type: "array",
      maxItems: REVIEW_MAX_OPS,
      items: {
        type: "object",
        properties: {
          op: {
            type: "string",
            enum: [
              "add_entry",
              "edit_entry",
              "supersede_entry",
              "archive_entry",
              "confirm_entry",
              "add_journal",
              "close_thread",
              "set_tone",
              "open_chapter",
              "close_chapter",
              "add_watch",
              "set_signal",
              "close_signal",
              "decide_suggestion",
            ],
          },
          id: { type: "string" },
          version: VERSION_SCHEMA,
          text: { type: "string" },
          kind: { type: "string", enum: [...REVIEWER_KINDS] },
          path: {
            type: "string",
            description: "add_entry: peers/<subject>.md (default), people/<slug>.md or topics/<slug>.md.",
          },
          from: FROM,
          quote: { type: "string" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          basis: { type: "string", enum: ["explicit", "inferred"] },
          premise_ids: {
            type: "array",
            items: { type: "string" },
            description: "Entry ids this rests on. Required, with a user message, to promote a note.",
          },
          note_id: {
            type: "string",
            description:
              "add_entry: a note from <notes> that this fact promotes. Needs premise_ids and a user message in from.",
          },
          event_id: {
            type: "string",
            description:
              "An app event from <app_events>. A note keeps the moment. An entry is for when it is clearly durable, and then it is not a signal.",
          },
          entities: { type: "array", items: { type: "string" } },
          trigger: { type: "string", enum: [...TRIGGERS] },
          cues: {
            ...CUES_SCHEMA,
            description: "What should bring an open loop back to mind, lowercase, with synonyms. At most 12 in all.",
          },
          salience: { type: "number", minimum: 0, maximum: 1 },
          expires_at: DATE,
          due_at: DATE,
          owner_party: { type: "string", enum: ["user", "agent"] },
          loop_state: { type: "string", enum: ["open", "done", "dropped"] },
          outcome_of: {
            type: "string",
            description: "An outcome episode: the id of the recommendation or decision it resolves.",
          },
          valence: { type: "string", enum: [...VALENCES] },
          recurs_on: { type: "string", description: "MM-DD, for a date that comes back every year." },
          occasion_tone: { type: "string", enum: [...OCCASION_TONES] },
          reason: {
            type: "string",
            description: "archive_entry, decide_suggestion reject: why. close_thread: resumed, finished or declined.",
          },
          decision: { type: "string", enum: ["accept", "reject", "duplicate"] },
          of: { type: "string", description: "decide_suggestion duplicate: the entry that already says it." },
          label: {
            type: "string",
            description: 'open_chapter: two or three words for the period, like "Berlin" or "the new job".',
          },
          tone: {
            type: "string",
            enum: [...TONES],
            description:
              "set_tone: the conversation's tone. sensitive while a hard moment is near it; calm once a later range clearly moves past it.",
          },
          type: { type: "string", enum: ["session_summary", "open_thread", "note"] },
          holder: {
            type: "string",
            enum: ["user", "agent"],
            description:
              "open_thread: whose unfinished business. user (default) is theirs; agent is a question the assistant still has and should ask later.",
          },
          check: { type: "string", description: "add_watch: where to look, and for what." },
          key: { type: "string", description: "set_signal, close_signal: a declared signal key." },
          value: { description: "set_signal: the value, as the schema declares it." },
          signals: {
            type: "object",
            description: "add_entry, supersede_entry: declared signal values this entry states.",
          },
          category: { type: "string", description: "add_watch: a short slug, like email, travel or delivery." },
          deadline_at: {
            type: "string",
            description: "add_watch: when the news stops being useful, if there is such a time. ISO or YYYY-MM-DD.",
          },
          hint: {
            type: "object",
            description: "add_watch: the tool that can check it, and an app event that would answer it.",
            properties: { tool: { type: "string" }, query: { type: "string" }, event: { type: "string" } },
          },
        },
        required: ["op"],
      },
    },
  },
  required: ["ops"],
} as const;

const WATCH_OPS = new Set(["add_watch"]);
const WATCH_FIELDS = new Set(["check", "category", "deadline_at", "hint"]);
const SIGNAL_OPS = new Set(["set_signal", "close_signal"]);
const SIGNAL_FIELDS = new Set(["signals", "key", "value"]);
const SUGGESTION_OPS = new Set(["decide_suggestion"]);
const SUGGESTION_FIELDS = new Set(["decision", "of"]);

export function reviewSchema(opts: {
  implicitWatches: boolean;
  hasSignals: boolean;
  hasSuggestions: boolean;
}): Record<string, unknown> {
  if (opts.implicitWatches && opts.hasSignals && opts.hasSuggestions) return REVIEW_SCHEMA;
  const dropOps = new Set([
    ...(opts.implicitWatches ? [] : WATCH_OPS),
    ...(opts.hasSignals ? [] : SIGNAL_OPS),
    ...(opts.hasSuggestions ? [] : SUGGESTION_OPS),
  ]);
  const dropFields = new Set([
    ...(opts.implicitWatches ? [] : WATCH_FIELDS),
    ...(opts.hasSignals ? [] : SIGNAL_FIELDS),
    ...(opts.hasSuggestions ? [] : SUGGESTION_FIELDS),
  ]);
  const items = REVIEW_SCHEMA.properties.ops.items;
  const properties = Object.fromEntries(
    Object.entries(items.properties)
      .filter(([k]) => !dropFields.has(k))
      .map(([k, v]) =>
        k === "op" ? [k, { ...v, enum: items.properties.op.enum.filter((o) => !dropOps.has(o)) }] : [k, v],
      ),
  );
  return {
    ...REVIEW_SCHEMA,
    properties: { ops: { ...REVIEW_SCHEMA.properties.ops, items: { ...items, properties } } },
  };
}

export interface Lease {
  sessionId: string;
  user: string;
  /** The run that holds the lease (§3.2 step 1). */
  run: string;
}

export interface RangeMessage {
  ref: string;
  id: string;
  seq: number;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

/** One snapshot of a session (§3.2 step 2): the messages after the cursor, up to the chunk size. */
export interface Range {
  messages: RangeMessage[];
  /** More unreviewed messages exist after this chunk (I8). */
  more: boolean;
  /** When the previous range ended, for "notes since the last review". */
  since: string | null;
}

export type ReviewOutcome =
  | { status: "ok"; written: number; skipped: number; summary: boolean; rejected: string[] }
  | { status: "invalid"; issues: string[] }
  | { status: "conflict" }
  | { status: "postponed"; detail: string };

export interface ShownNote {
  id: string;
  content: string;
  createdAt: string;
}

export interface ShownEvent {
  id: string;
  type: string;
  at: string;
  data: string;
  witnesses: string[];
}

export interface ReviewPlan {
  ops: BatchOp[];
  labels: string[];
  journal: Stmt[];
  chapter: Stmt[];
  meta: Stmt[];
  written: Partial<Record<"session_summary" | "open_thread" | "tone" | "chapter", number>>;
  issues: string[];
  dropped: string[];
  watches: number;
  usedEvents: Set<string>;
  eventNotes: number;
  signals: Stmt[];
  keys: Set<string>;
}

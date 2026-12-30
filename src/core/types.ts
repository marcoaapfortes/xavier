/** Who made a write (I4). Ranked by AUTHORITY for I5. */
export const AUTHORS = ["user", "app", "reviewer", "lead", "gardener"] as const;
export type Author = (typeof AUTHORS)[number];

export interface Actor {
  author: Author;
  /** The agent that caused the write (I4, §3.6). */
  agentId?: string | null;
}

/** §3.10: a period of the subject's life ("the Berlin month"). At most one is current. */
export interface Chapter {
  id: string;
  user: string;
  label: string;
  startedAt: string;
  endedAt: string | null;
  author: Author;
  createdAt: string;
  updatedAt: string;
}

export const KINDS = [
  "identity",
  "attribute",
  "relationship",
  "rapport",
  "instruction",
  "preference",
  "state",
  "commitment",
  "goal",
  "watch",
  "routine",
  "insight",
  "episode",
] as const;
export type Kind = (typeof KINDS)[number];

export type EntryStatus = "active" | "superseded" | "archived";
export type Basis = "explicit" | "inferred";
export type Confidence = "high" | "medium" | "low";
export type LoopState = "open" | "done" | "dropped";
/** How an outcome went for the decision it resolves (§3.9.3). */
export const VALENCES = ["good", "bad", "mixed"] as const;
export type Valence = (typeof VALENCES)[number];
/**
 * How a recurring date may be brought up (§3.9.5): `celebrate` ahead of time, `quiet` only
 * when the user brings up the topic, `never` proactively. Hard dates (a loss) are `never`.
 */
export const OCCASION_TONES = ["celebrate", "quiet", "never"] as const;
export type OccasionTone = (typeof OCCASION_TONES)[number];
/** What brings an open loop back (§3.8): a time, an app event, or a cue in conversation. */
export const TRIGGERS = ["time", "event", "cue"] as const;
export type Trigger = (typeof TRIGGERS)[number];
/** The contexts that should bring an entry back to mind (§3.8), lowercase. */
export const CUE_TYPES = ["people", "places", "activities", "objects", "tools", "times"] as const;
export type CueType = (typeof CUE_TYPES)[number];
export type Cues = Partial<Record<CueType, string[]>>;

export interface Entry {
  id: string;
  ns: string;
  path: string;
  user: string | null;
  content: string;
  version: number;
  author: Author;
  agentId: string | null;
  status: EntryStatus;
  supersededBy: string | null;
  originMsgIds: string[];
  /** The app event this entry was drawn from, when it was not said in a message (§2.2). */
  evidenceEventId: string | null;
  /** The helper suggestion this fact was accepted from (journal row id), or null. */
  suggestionId: string | null;
  kind: Kind;
  basis: Basis;
  premiseIds: string[];
  entities: string[];
  mentions: number;
  observedAt: string | null;
  expiresAt: string | null;
  contentHash: string;
  observer: string | null;
  quote: string | null;
  confidence: Confidence | null;
  dueAt: string | null;
  loopState: LoopState | null;
  trigger: Trigger | null;
  cues: Cues | null;
  /** 0–1: stakes, mentions, openness and recency, for the association check (§3.8). */
  salience: number | null;
  ownerParty: "user" | "agent" | null;
  /** For an outcome `episode`: the recommendation or decision it resolves (§3.9.3). */
  outcomeOf: string | null;
  valence: Valence | null;
  lastConfirmedAt: string | null;
  /** `MM-DD` for a date that recurs every year (§3.9.5). */
  recursOn: string | null;
  occasionTone: OccasionTone | null;
  /**
   * For a habit (§3.8): when the pattern last happened — the newest premise's date — and
   * its period in whole days (the median gap, at least 1). Set by the store from the
   * premises, never by the caller; null on anything that is not an inferred, cued attribute.
   */
  lastSeenAt: string | null;
  periodDays: number | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  archivedBy: Author | null;
  archivedReason: string | null;
  lastRecalledAt: string | null;
  recallCount: number;
  /**
   * For an instruction: how the user confirmed it as a standing rule (I14). `user`: they
   * wrote, edited or confirmed it; `user_words`: the lead quoted their own message. Null
   * means a candidate. Set by the store, never by the caller.
   */
  ruleConfirmed: RuleConfirmation | null;
  /**
   * For a candidate rule: the confirmed rule it would replace. The old rule keeps binding
   * until the user confirms this one (I14). Set by the store.
   */
  replaces: string | null;
}

export type RuleConfirmation = "user" | "user_words";

/** What a caller supplies to add an entry. Everything else is derived. */
export interface NewEntry {
  path: string;
  user?: string | null;
  content: string;
  kind: Kind;
  basis?: Basis;
  premiseIds?: string[];
  entities?: string[];
  originMsgIds?: string[];
  /** Set by the reviewer when the fact comes from one shown app event. */
  evidenceEventId?: string | null;
  suggestionId?: string | null;
  observedAt?: string | null;
  expiresAt?: string | null;
  observer?: string | null;
  quote?: string | null;
  confidence?: Confidence | null;
  dueAt?: string | null;
  loopState?: LoopState | null;
  trigger?: Trigger | null;
  cues?: Cues | null;
  salience?: number | null;
  ownerParty?: "user" | "agent" | null;
  outcomeOf?: string | null;
  valence?: Valence | null;
  recursOn?: string | null;
  /** Defaults to `quiet` when `recursOn` is set. */
  occasionTone?: OccasionTone | null;
}

/** Fields `edit` may change: correcting a wrong fact keeps its identity (§2.6). */
export type EntryPatch = Partial<
  Pick<
    Entry,
    | "content"
    | "path"
    | "kind"
    | "basis"
    | "premiseIds"
    | "entities"
    | "observedAt"
    | "expiresAt"
    | "quote"
    | "confidence"
    | "dueAt"
    | "loopState"
    | "trigger"
    | "cues"
    | "salience"
    | "ownerParty"
    | "outcomeOf"
    | "valence"
    | "lastConfirmedAt"
    | "mentions"
    | "recursOn"
    | "occasionTone"
  >
>;

export interface EntryVersion {
  version: number;
  author: Author;
  agentId: string | null;
  createdAt: string;
  entry: Entry;
}

export interface EntryHistory {
  /** The supersession chain this entry belongs to, oldest first (§2.6). */
  chain: Entry[];
  /** Every stored version of this entry, oldest first (I3). */
  versions: EntryVersion[];
}

/** Journal row types (§2.3). */
export const JOURNAL_TYPES = ["note", "session_summary", "open_thread", "proposal", "digest"] as const;
export type JournalType = (typeof JOURNAL_TYPES)[number];

export interface RecallResult {
  id: string;
  /** Where the text lives: an entry's file, `journal/YYYY-MM.md`, or `messages/<session id>`. */
  path: string;
  source: "entry" | "journal" | "message";
  user: string | null;
  kind: Kind | JournalType | "message";
  content: string;
  /** When it was said (`observed_at`, or when the row was written). */
  observedAt: string;
  /** "re: Rex", plus due date and state for a commitment (§4.2 step 6). */
  context: string | null;
  /** "possibly outdated (stated 2026-03-02)" past the kind's freshness window (§3.9.4). */
  stale: string | null;
  score: number;
}

export interface ErasureReceipt {
  id: string;
  ns: string;
  subjectHash: string | null;
  scope: "subject" | "entry";
  targetId: string | null;
  rowCounts: Record<string, number>;
  requestedVia: RequestedVia;
  createdAt: string;
}

export type RequestedVia = "api" | "user_tool" | "admin";

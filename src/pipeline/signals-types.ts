import type { Actor, Author } from "../core/types.js";

/** A Standard Schema validator (zod, valibot, arktype...): https://standardschema.dev */
export interface StandardSchema {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    validate(value: unknown): StandardResult | Promise<StandardResult>;
  };
}

type StandardResult =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: readonly { readonly message: string }[] };

export type SignalType = "string" | "number" | "boolean" | "date";

/**
 * One declared key. A type name (`"number"`), a list of allowed values, a spec with a
 * description for the models, or any Standard Schema validator such as a zod schema.
 */
export type SignalDef =
  | SignalType
  | readonly string[]
  | { type: SignalType | "list"; values?: readonly string[]; about?: string }
  | { schema: StandardSchema; about?: string }
  | StandardSchema;

export type SignalSchema = Record<string, SignalDef>;

export type SignalStatus = "provisional" | "active" | "superseded";
export const SIGNAL_STATUSES: readonly SignalStatus[] = ["provisional", "active", "superseded"];

export interface Signal {
  id: string;
  user: string;
  key: string;
  value: unknown;
  /** `explicit`: the user said it. `inferred`: derived from what they said or did. */
  kind: "explicit" | "inferred";
  status: SignalStatus;
  /** 0–1. */
  confidence: number | null;
  sourceEntryId: string;
  author: Author;
  agentId: string | null;
  version: number;
  supersededBy: string | null;
  validFrom: string;
  validTo: string | null;
}

/** What `onChange` receives: the key's current value after a commit, or `null` once it closed. */
export type SignalListener = (subject: string, key: string, value: unknown, signal: Signal | null) => void;

export const CONFIDENCE = { high: 0.9, medium: 0.6, low: 0.3 } as const;

export const CURRENT_SIGNALS = "status IN ('provisional', 'active')";

export interface CompiledSignal {
  key: string;
  describe: string;
  check(value: unknown): Promise<{ value: unknown } | { issue: string }>;
}

export interface SignalWriteInput {
  user: string;
  key: string;
  value: unknown;
  sourceEntryId: string;
  actor: Actor;
  status: "provisional" | "active";
  kind?: "explicit" | "inferred";
  confidence?: number | null;
}

export function rowToSignal(r: Record<string, unknown>): Signal {
  return {
    id: String(r.id),
    user: String(r.subject),
    key: String(r.key),
    value: JSON.parse(String(r.value_json)),
    kind: r.kind === "inferred" ? "inferred" : "explicit",
    status: String(r.status) as SignalStatus,
    confidence: r.confidence == null ? null : Number(r.confidence),
    sourceEntryId: String(r.source_entry_id),
    author: String(r.author) as Author,
    agentId: (r.agent_id as string | null) ?? null,
    version: Number(r.version),
    supersededBy: (r.superseded_by as string | null) ?? null,
    validFrom: String(r.valid_from),
    validTo: (r.valid_to as string | null) ?? null,
  };
}

/** A confidence word from a model, as the stored number. */
export function confidenceValue(word: unknown): number | null {
  return typeof word === "string" && word in CONFIDENCE ? CONFIDENCE[word as keyof typeof CONFIDENCE] : null;
}

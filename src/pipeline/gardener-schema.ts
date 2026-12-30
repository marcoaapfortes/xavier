import type { Actor, Entry, Kind } from "../core/types.js";
import type { Stmt } from "../storage/driver.js";
import type { BatchOp } from "../storage/entries.js";
import { CUES_SCHEMA, VERSION_SCHEMA } from "./shared.js";

/** Changed rows per run (`garden_batch`, §3.3). */
export const GARDEN_BATCH = 100;
/** §4.6: a fact nobody recalled in this long is a candidate for archiving. */
export const RARELY_USED_DAYS = 180;
export const GARDEN_MAX_OPS = 60;
export const INSIGHT_DAYS = 7;
export const GARDENER: Actor = { author: "gardener", agentId: "gardener" };
export const GARDEN_ADD_KINDS = ["attribute", "preference", "insight"] as const satisfies readonly Kind[];
export const GARDEN_EDIT_KINDS = [
  "identity",
  "attribute",
  "relationship",
  "preference",
  "state",
  "episode",
  "goal",
  "insight",
] as const satisfies readonly Kind[];

export const GARDEN_SCHEMA = {
  type: "object",
  properties: {
    ops: {
      type: "array",
      maxItems: GARDEN_MAX_OPS,
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["edit_entry", "archive_entry", "add_entry", "close_signal", "add_journal"] },
          id: { type: "string" },
          version: VERSION_SCHEMA,
          text: { type: "string" },
          kind: { type: "string", enum: [...new Set([...GARDEN_EDIT_KINDS, ...GARDEN_ADD_KINDS])] },
          path: {
            type: "string",
            description: "edit_entry: move it, e.g. from MEMORY.md to peers/<subject>.md or topics/<slug>.md.",
          },
          reason: {
            type: "string",
            description: "archive_entry: why. Merges say `merged into <id>`, contradictions `contradicted by <id>`.",
          },
          premise_ids: { type: "array", items: { type: "string" } },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          expires_at: { type: "string", description: "YYYY-MM-DD." },
          entities: { type: "array", items: { type: "string" } },
          cues: CUES_SCHEMA,
          key: { type: "string", description: "close_signal: a declared signal key." },
          type: { type: "string", enum: ["digest"] },
          replaces: {
            type: "array",
            items: { type: "string" },
            description: "add_journal: the journal ids the digest replaces.",
          },
        },
        required: ["op"],
      },
    },
  },
  required: ["ops"],
} as const;

export function gardenSchema(opts: { hasSignals: boolean }): Record<string, unknown> {
  if (opts.hasSignals) return GARDEN_SCHEMA;
  const items = GARDEN_SCHEMA.properties.ops.items;
  const properties = Object.fromEntries(
    Object.entries(items.properties)
      .filter(([k]) => k !== "key")
      .map(([k, v]) =>
        k === "op" ? [k, { ...v, enum: items.properties.op.enum.filter((o) => o !== "close_signal") }] : [k, v],
      ),
  );
  return {
    ...GARDEN_SCHEMA,
    properties: { ops: { ...GARDEN_SCHEMA.properties.ops, items: { ...items, properties } } },
  };
}

export interface TidyResult {
  /** `null` for shared rows that belong to no subject. */
  user: string | null;
  status: "ok" | "skipped" | "postponed" | "invalid" | "conflict";
  /** Changed rows looked at. */
  rows: number;
  /** Operations applied, archives of expired temporary facts included. */
  written: number;
  digests: number;
  issues?: string[];
}

export interface TidyOptions {
  /** Subjects per call, one model call each (default 10). */
  limit?: number;
  /** Changed rows per subject (default 100). */
  batch?: number;
  /** Only rows changed at least this long ago; lazy maintenance waits for a conversation to settle. */
  settledMs?: number;
}

export interface JournalRow {
  id: string;
  type: string;
  content: string;
  createdAt: string;
}

export interface GardenInput {
  changed: Entry[];
  neighbours: Entry[];
  rare: Entry[];
  overflow: Entry[];
  shown: Map<string, Entry>;
  expired: Entry[];
  journal: JournalRow[];
  signals: { id: string; version: number; dirty: boolean }[];
  insightAllowed: boolean;
  hasChangedOverlap: boolean;
  hasBrokenPremise: boolean;
  text: string;
}

export interface GardenPlan {
  ops: BatchOp[];
  labels: string[];
  before: Stmt[];
  after: Stmt[];
  keys: Set<string>;
  issues: string[];
  digests: number;
}

export function emptyGardenPlan(): GardenPlan {
  return { ops: [], labels: [], before: [], after: [], keys: new Set(), issues: [], digests: 0 };
}

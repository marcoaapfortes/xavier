import type { Row } from "./driver.js";
import type { Entry } from "../core/types.js";

type Codec = "text" | "int" | "real" | "list" | "json";

const ENTRY_COLUMNS: readonly (readonly [keyof Entry, string, Codec])[] = [
  ["id", "id", "text"],
  ["ns", "ns", "text"],
  ["path", "path", "text"],
  ["user", "subject", "text"],
  ["content", "content", "text"],
  ["version", "version", "int"],
  ["author", "author", "text"],
  ["agentId", "agent_id", "text"],
  ["status", "status", "text"],
  ["supersededBy", "superseded_by", "text"],
  ["originMsgIds", "origin_msg_ids", "list"],
  ["evidenceEventId", "evidence_event_id", "text"],
  ["suggestionId", "suggestion_id", "text"],
  ["kind", "kind", "text"],
  ["basis", "basis", "text"],
  ["premiseIds", "premise_ids", "list"],
  ["entities", "entities", "list"],
  ["mentions", "mentions", "int"],
  ["observedAt", "observed_at", "text"],
  ["expiresAt", "expires_at", "text"],
  ["contentHash", "content_hash", "text"],
  ["observer", "observer", "text"],
  ["quote", "quote", "text"],
  ["confidence", "confidence", "text"],
  ["dueAt", "due_at", "text"],
  ["loopState", "loop_state", "text"],
  ["trigger", '"trigger"', "text"],
  ["cues", "cues_json", "json"],
  ["salience", "salience", "real"],
  ["ownerParty", "owner_party", "text"],
  ["outcomeOf", "outcome_of", "text"],
  ["valence", "valence", "text"],
  ["lastConfirmedAt", "last_confirmed_at", "text"],
  ["recursOn", "recurs_on", "text"],
  ["occasionTone", "occasion_tone", "text"],
  ["lastSeenAt", "last_seen_at", "text"],
  ["periodDays", "period_days", "int"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  ["archivedAt", "archived_at", "text"],
  ["archivedBy", "archived_by", "text"],
  ["archivedReason", "archived_reason", "text"],
  ["lastRecalledAt", "last_recalled_at", "text"],
  ["recallCount", "recall_count", "int"],
  ["ruleConfirmed", "rule_confirmed", "text"],
  ["replaces", "replaces", "text"],
];

/** `SELECT` list that yields columns named as the result keys rowToEntry expects. */
export const ENTRY_SELECT = ENTRY_COLUMNS.map(([, col]) => `e.${col}`).join(", ");

export function rowToEntry(row: Row): Entry {
  const out: Record<string, unknown> = {};
  for (const [field, col, codec] of ENTRY_COLUMNS) {
    const v = row[col.replaceAll('"', "")];
    switch (codec) {
      case "int":
        out[field] = v == null ? null : Number(v);
        break;
      case "real":
        out[field] = v == null ? null : Number(v);
        break;
      case "list":
        out[field] = typeof v === "string" && v ? (JSON.parse(v) as string[]) : [];
        break;
      case "json":
        out[field] = typeof v === "string" ? (JSON.parse(v) as unknown) : null;
        break;
      case "text":
        out[field] = v ?? null;
        break;
    }
  }
  return out as unknown as Entry;
}

function encode(value: unknown, codec: Codec): unknown {
  if (codec === "list") return JSON.stringify(value ?? []);
  if (codec === "json") return value == null ? null : JSON.stringify(value);
  return value ?? null;
}

function dirty(entry: Entry): number {
  return entry.author === "gardener" || entry.kind === "rapport" ? 0 : 1;
}

export function insertEntrySql(entry: Entry): { sql: string; params: unknown[] } {
  const cols = ENTRY_COLUMNS.map(([, col]) => col);
  return {
    sql: `INSERT INTO entries (${cols.join(", ")}, chapter_id, dirty) VALUES (${cols.map(() => "?").join(", ")}, (SELECT c.id FROM chapters c WHERE c.ns = ? AND c.subject = ? AND c.ended_at IS NULL), ${dirty(entry)})`,
    params: [...ENTRY_COLUMNS.map(([field, , codec]) => encode(entry[field], codec)), entry.ns, entry.user],
  };
}

/** Writes every column of `entry` over the stored row. Callers guard the version first. */
export function updateEntrySql(entry: Entry): { sql: string; params: unknown[] } {
  const cols = ENTRY_COLUMNS.filter(([field]) => field !== "id" && field !== "ns");
  return {
    sql: `UPDATE entries SET ${cols.map(([, col]) => `${col} = ?`).join(", ")}, dirty = ${dirty(entry)} WHERE ns = ? AND id = ?`,
    params: [...cols.map(([field, , codec]) => encode(entry[field], codec)), entry.ns, entry.id],
  };
}

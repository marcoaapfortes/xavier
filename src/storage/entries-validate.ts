import { AuthorityError, ConflictError, ValidationError } from "../core/errors.js";
import {
  AUTHORS,
  CUE_TYPES,
  KINDS,
  OCCASION_TONES,
  TRIGGERS,
  VALENCES,
  type Actor,
  type Author,
  type Cues,
  type CueType,
  type Entry,
} from "../core/types.js";
import { normalizeText, sha256Hex } from "../core/util.js";

/** Entries are short, single facts (§3.5). */
export const MAX_ENTRY_CHARS = 200;
export const MAX_QUOTE_CHARS = 200;

/** The archive reason of an inference the user or app turned down (§2.7). */
export const DECLINED = "declined";

/** I5: a higher rank overrides a lower one. */
export const AUTHORITY_RANK: Record<Author, number> = { user: 4, app: 3, reviewer: 2, gardener: 2, lead: 1 };

const SLUG = /^[a-z0-9][a-z0-9._-]*$/;
const RELATIVE_DATE =
  /\b(yesterday|today|tonight|tomorrow|(last|this|next) (night|morning|afternoon|evening|week|weekend|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|\d+ (days?|weeks?|months?|years?) ago|in \d+ (days?|weeks?|months?))\b/i;
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MAX_CUES = 12;
const MAX_CUE_CHARS = 40;
const BASES: readonly string[] = ["explicit", "inferred"];
const OWNER_PARTIES: readonly string[] = ["user", "agent"];

/**
 * Whether `actor` may change or archive a row written by `rowAuthor` (I5). Nobody overrides
 * a higher authority, and the gardener never touches the user's rows (exact-duplicate
 * merges are a separate, narrower operation).
 */
export function mayOverride(actor: Author, rowAuthor: Author): boolean {
  if (actor === "gardener" && rowAuthor === "user") return false;
  return AUTHORITY_RANK[actor] >= AUTHORITY_RANK[rowAuthor];
}

export function checkAuthority(actor: Actor, row: Entry, op: string): void {
  if (!mayOverride(actor.author, row.author)) {
    throw new AuthorityError(`${actor.author} may not ${op} an entry written by ${row.author} (I5)`);
  }
}

export function normalizeQuote(text: string): string {
  return normalizeText(text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')).replace(
    /^["']+|["']+$/g,
    "",
  );
}

export async function contentHash(content: string): Promise<string> {
  return sha256Hex(normalizeText(content));
}

export function checkExpected(e: Entry, expected: number | undefined): void {
  if (expected !== undefined && e.version !== expected) {
    throw new ConflictError(`entry ${e.id} is at version ${e.version}, expected ${expected}`);
  }
}

export function archived(current: Entry, reason: string, actor: Actor, at: string): Entry {
  if (current.status === "archived") throw new ValidationError([`${current.id} is already archived`]);
  if (!reason.trim()) throw new ValidationError(["archive needs a reason"]);
  return {
    ...current,
    status: "archived",
    version: current.version + 1,
    updatedAt: at,
    archivedAt: at,
    archivedBy: actor.author,
    archivedReason: reason,
  };
}

export function relativeDateIssue(content: string): string | null {
  const m = RELATIVE_DATE.exec(content);
  return m ? `"${m[0]}" is relative; write the date it means (YYYY-MM-DD)` : null;
}

export function definedOnly<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function recurringDate(value: string): boolean {
  const m = /^(\d\d)-(\d\d)$/.exec(value);
  if (!m) return false;
  const month = Number(m[1]);
  const day = Number(m[2]);
  const maxDay = DAYS_IN_MONTH[month - 1];
  return maxDay !== undefined && month >= 1 && month <= 12 && day >= 1 && day <= maxDay;
}

/** Lowercase, trimmed, without duplicates or empty lists, and at most `MAX_CUES` (the longest lists give up their last ones: extra hints never cost the fact); an unknown shape is left for validation to report. */
export function normalizeCues(cues: Cues): Cues {
  const raw: unknown = cues;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return cues;
  const out: Cues = {};
  for (const [type, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) return cues;
    const clean = [
      ...new Set(
        list.map((c: unknown) =>
          typeof c === "string" ? c.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ") : c,
        ),
      ),
    ];
    if (clean.length) out[type as CueType] = clean as string[];
  }
  while (cueList(out).length > MAX_CUES) {
    Object.values(out)
      .reduce((longest, list) => (list.length > longest.length ? list : longest))
      .pop();
  }
  return out;
}

/** Every cue, whatever its type. */
export function cueList(cues: Cues | null | undefined): string[] {
  if (!cues) return [];
  const lists: (string[] | undefined)[] = Object.values(cues);
  return lists.flatMap((l) => l ?? []);
}

/** Normalized cues, or a validation error. An empty object becomes an empty cue set. */
export function storedCues(cues: Cues): Cues {
  const normalized = normalizeCues(cues);
  const issues = cueIssues(normalized);
  if (issues.length) throw new ValidationError(issues);
  return normalized;
}

function cueIssues(cues: Cues): string[] {
  const raw: unknown = cues;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return [`cues is an object of lists: { ${CUE_TYPES.map((t) => `${t}?`).join(", ")} }`];
  const issues: string[] = [];
  for (const [type, list] of Object.entries(raw)) {
    if (!CUE_TYPES.includes(type as CueType)) issues.push(`unknown cue type: ${type}`);
    else if (!Array.isArray(list) || list.some((c) => typeof c !== "string" || !c.trim() || c.length > MAX_CUE_CHARS)) {
      issues.push(`cues.${type} is a list of words or short phrases, each at most ${MAX_CUE_CHARS} characters`);
    }
  }
  return issues;
}

export function instant(v: string | null | undefined): string | null {
  if (v == null) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? v : new Date(t).toISOString();
}

export function validateShape(e: Entry, actor: Actor): string[] {
  const issues: string[] = [];
  if (!AUTHORS.includes(actor.author)) issues.push(`unknown author: ${actor.author}`);
  if (typeof e.content !== "string" || !e.content.trim()) issues.push("content is empty");
  else if (e.content.length > MAX_ENTRY_CHARS)
    issues.push(`content is ${e.content.length} characters; the limit is ${MAX_ENTRY_CHARS}`);
  else if (actor.author !== "user" && actor.author !== "app") {
    const relative = relativeDateIssue(e.content);
    if (relative) issues.push(relative);
  }
  if (!KINDS.includes(e.kind)) issues.push(`unknown kind: ${e.kind}`);
  if (!BASES.includes(e.basis)) issues.push(`unknown basis: ${e.basis}`);
  const fromMessages =
    ((e.kind === "commitment" && e.trigger === "cue") || e.kind === "watch") && e.originMsgIds.length > 0;
  if (e.basis === "inferred" && e.premiseIds.length === 0 && !fromMessages && !e.evidenceEventId && !e.suggestionId)
    issues.push("an inferred entry must list its premise_ids (§2.7)");
  if (e.suggestionId && (actor.author !== "reviewer" || e.basis !== "inferred"))
    issues.push("a suggestion becomes an inferred entry only through the reviewer");
  if (e.evidenceEventId && actor.author !== "reviewer")
    issues.push("an app event becomes an entry only through the reviewer");
  if (e.kind === "state" && !e.expiresAt) issues.push("a state entry needs expires_at");
  if (e.confidence != null && !["high", "medium", "low"].includes(e.confidence))
    issues.push(`unknown confidence: ${e.confidence}`);
  if (e.loopState != null && !["open", "done", "dropped"].includes(e.loopState))
    issues.push(`unknown loop_state: ${e.loopState}`);
  if (e.ownerParty != null && !OWNER_PARTIES.includes(e.ownerParty))
    issues.push(`unknown owner_party: ${e.ownerParty}`);
  if (e.quote != null && e.quote.length > MAX_QUOTE_CHARS)
    issues.push(`quote is longer than ${MAX_QUOTE_CHARS} characters`);
  if (e.valence != null && !VALENCES.includes(e.valence)) issues.push(`unknown valence: ${e.valence}`);
  if (e.outcomeOf != null) {
    if (e.kind !== "episode") issues.push("an outcome (outcome_of) is an episode");
    if (e.valence == null) issues.push("an outcome needs a valence: good, bad or mixed");
  }
  if (e.recursOn != null && !recurringDate(e.recursOn))
    issues.push(`recurs_on is MM-DD, a real day of the year: ${e.recursOn}`);
  if (e.occasionTone != null && !OCCASION_TONES.includes(e.occasionTone))
    issues.push(`unknown occasion_tone: ${e.occasionTone}`);
  if (e.occasionTone != null && e.recursOn == null) issues.push("occasion_tone needs recurs_on");
  if (e.trigger != null && !TRIGGERS.includes(e.trigger)) issues.push(`unknown trigger: ${e.trigger}`);
  if (e.cues != null) issues.push(...cueIssues(e.cues));
  if (e.trigger === "cue" && !cueList(e.cues).length) issues.push("a cue trigger needs cues");
  if (e.salience != null && !(typeof e.salience === "number" && e.salience >= 0 && e.salience <= 1))
    issues.push("salience is a number from 0 to 1");
  if (
    e.kind === "insight" &&
    (e.premiseIds.length < 2 || (e.basis !== "inferred" && e.author !== "user" && e.author !== "app"))
  ) {
    issues.push("an insight is inferred from at least two premises (§3.9.6)");
  }
  for (const [name, value] of [
    ["observed_at", e.observedAt],
    ["expires_at", e.expiresAt],
    ["due_at", e.dueAt],
    ["last_confirmed_at", e.lastConfirmedAt],
  ] as const) {
    if (value != null && Number.isNaN(Date.parse(value))) issues.push(`${name} is not a date: ${value}`);
  }
  issues.push(...validatePath(e.path, e.user));
  return issues;
}

export function observerOf(path: string, current: string | null = null): string | null {
  const m = /^relationship\/(.+)\.md$/.exec(path);
  return m?.[1] ?? current;
}

/** Which paths hold entries, and which of them belong to a subject (§2.1). */
export function validatePath(path: string, subject: string | null): string[] {
  if (subject != null && (!subject || subject.includes("/"))) return [`invalid subject: ${JSON.stringify(subject)}`];
  if (path === "MEMORY.md") return [];
  const m = /^(peers|people|topics|procedures|relationship)\/(.+)\.md$/.exec(path);
  if (!m) return [`entries live in MEMORY.md, peers/, people/, topics/, procedures/ or relationship/, not ${path}`];
  const dir = m[1];
  const name = m[2] ?? "";
  if (dir === "peers") {
    return name === subject ? [] : [`${path} holds facts about ${name}; its subject must be ${JSON.stringify(name)}`];
  }
  if (!SLUG.test(name)) return [`${path}: file names are lowercase slugs`];
  if (dir === "people" && subject == null) return [`${path} belongs to a subject (§2.1)`];
  if (dir === "procedures" && subject != null) return [`${path} is the agent's own knowledge and has no subject`];
  if (dir === "relationship" && subject == null) return [`${path} is one agent's view of one subject (§3.6)`];
  return [];
}

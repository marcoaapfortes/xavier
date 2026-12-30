import { throughDay, wallDate, type TimeRange } from "../core/time.js";
import type { Author, Entry, JournalType, Kind, RecallResult } from "../core/types.js";
import { estimateTokens } from "../core/util.js";

/** Tuning from §4.2. Kept together so the evals can ablate them. */
export const RANKING = {
  candidates: 50,
  trigramCandidates: 20,
  entityCandidates: 20,
  journalCandidates: 20,
  timeCandidates: 20,
  vectorCandidates: 50,
  /** Trigram terms shorter than this add noise rather than recall. */
  trigramMinChars: 4,
  rrfK: 60,
  authority: { user: 1.3, app: 1.2, reviewer: 1.0, lead: 0.9, gardener: 1.0 } satisfies Record<Author, number>,
  basis: { explicit: 1.0, inferred: 0.6 },
  /**
   * Days until a fact's rank halves with age. Facts that stay true (what happened, what someone
   * is) fade slowly; a contradiction supersedes them instead. Changing ones fade in months.
   */
  halfLifeDays: { attribute: 365, relationship: 365, episode: 365, insight: 365, default: 90 } as Partial<
    Record<Kind, number>
  > & { default: number },
  recencyExempt: new Set<string>(["identity", "instruction", "digest", "rapport"]),
  /** A date range the query mentions without asking for a time ranks matching rows higher. */
  timeBoost: 1.5,
  mmrLambda: 0.7,
  /**
   * Stages the retrieval evals switch off one at a time (§4.2). MMR is off: on the probe
   * profile it cost recall at every λ, with or without vectors (writes and the gardener
   * already merge near-duplicates).
   */
  stages: { fullText: true, trigram: true, entities: true, journal: true, vectors: true, mmr: false },
  k: 8,
  budget: 800,
};

/** §3.9.4: how long a fact stays fresh before search labels it "possibly outdated". */
export const FRESH_FOR_DAYS: Partial<Record<Kind, number>> = { attribute: 365, preference: 182, state: 61 };

const DAY_MS = 86_400_000;
export const WORD = /[\p{L}\p{N}]+/gu;
export const MAX_QUERY_TERMS = 32;

export interface Understood {
  terms: string[];
  /** Lowercased names the query mentions: its words and phrases, plus every known name an alias resolves to. */
  names: string[];
  /** The terms without stop words (all of them when nothing else is left), for word search. */
  words: string[];
  /** Files of the entities found in the query, and `people/<word>.md` for each word. */
  paths: string[];
  /** Entity names found in the query, for the "re: …" context line. */
  mentioned: Set<string>;
  range: TimeRange | null;
  tz: string;
}

/** A row that can be returned: an entry or a journal row. */
export interface Candidate {
  key: string;
  source: "entry" | "journal";
  entry: Entry | null;
  path: string;
  user: string | null;
  kind: Kind | JournalType;
  content: string;
  author: Author;
  observedAt: string;
  rrf: number;
}

export function terms(text: string): string[] {
  return [...new Set(text.normalize("NFKC").toLowerCase().match(WORD) ?? [])].slice(0, MAX_QUERY_TERMS);
}

/** Lowercase without accents, so "Sao" finds "São" when matching names in JS. */
export function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * Turns free text into a safe FTS5 query: each word becomes a quoted term, joined with
 * OR so BM25 ranks rows by how many and how rare the matching words are. User text
 * never reaches FTS5's query syntax (column filters, NEAR, `*`).
 */
/** `journal/YYYY-MM.md`, by the month in the subject's timezone (§5.2). */
export function journalPath(at: string, tz: string): string {
  const w = wallDate(new Date(at), tz);
  return `journal/${w.y}-${String(w.m).padStart(2, "0")}.md`;
}

function prior(
  c: Pick<Candidate, "author" | "path" | "kind" | "observedAt"> & { basis?: Entry["basis"] | undefined },
  now: Date,
): number {
  let p = RANKING.authority[c.author];
  p *= c.basis === "inferred" ? RANKING.basis.inferred : RANKING.basis.explicit;
  p *= pathPrior(c.path);
  if (!RANKING.recencyExempt.has(c.kind)) {
    const ageDays = Math.max(0, now.getTime() - Date.parse(c.observedAt)) / DAY_MS;
    p *= Math.pow(0.5, ageDays / (RANKING.halfLifeDays[c.kind as Kind] ?? RANKING.halfLifeDays.default));
  }
  return p;
}

export function candidatePrior(c: Candidate, now: Date): number {
  return prior({ ...c, basis: c.entry?.basis }, now);
}

function pathPrior(path: string): number {
  if (path === "MEMORY.md") return 1.2;
  if (path.startsWith("peers/")) return 1.1;
  if (path.startsWith("journal/")) return 0.8;
  return 1.0;
}

/** Maximal Marginal Relevance (λ = 0.7) over word sets, so near-identical lines don't fill every slot. */
export function mmr<T extends { score: number; c: { content: string } }>(candidates: T[], k: number): T[] {
  if (candidates.length <= 1) return candidates.slice(0, k);
  const first = candidates[0]?.score ?? 0;
  const top = first === 0 ? 1 : first;
  const words = new Map(candidates.map((c) => [c, new Set(c.c.content.toLowerCase().match(WORD) ?? [])]));
  const empty = new Set<string>();
  const picked: T[] = [];
  const pool = [...candidates];
  while (picked.length < k && pool.length) {
    let best = 0;
    let bestValue = -Infinity;
    pool.forEach((c, i) => {
      const cWords = words.get(c) ?? empty;
      const redundancy = picked.reduce((max, p) => Math.max(max, jaccard(cWords, words.get(p) ?? empty)), 0);
      const value = RANKING.mmrLambda * (c.score / top) - (1 - RANKING.mmrLambda) * redundancy;
      if (value > bestValue) {
        bestValue = value;
        best = i;
      }
    });
    const [chosen] = pool.splice(best, 1);
    if (chosen) picked.push(chosen);
  }
  return picked;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}

export function toResult(c: Candidate, score: number, q: Understood, now: Date): RecallResult {
  const path = c.source === "journal" ? journalPath(c.observedAt, q.tz) : c.path;
  return {
    id: c.key,
    path,
    source: c.source,
    user: c.user,
    kind: c.kind,
    content: c.content,
    observedAt: c.observedAt,
    context: c.entry ? contextLine(c.entry, q.tz, q.mentioned) : null,
    stale: c.entry ? staleLabel(c.entry, now, q.tz) : null,
    score,
  };
}

function contextLine(e: Entry, tz: string, mentioned: ReadonlySet<string> = new Set()): string | null {
  const parts: string[] = [];
  const about =
    e.entities.find((n) => mentioned.has(n)) ??
    e.entities[0] ??
    (e.path.startsWith("people/") ? e.path.slice("people/".length, -".md".length) : undefined);
  if (about) parts.push(`re: ${about}`);
  if (e.kind === "commitment") {
    const due = e.dueAt ? `due ${throughDay(e.dueAt, tz)}` : "no due date";
    parts.push(`${due}, ${e.loopState ?? "open"}`);
  }
  return parts.length ? parts.join("; ") : null;
}

/** §3.9.4: "possibly outdated (stated 2026-03-02)" once a fact is past its freshness window. */
export function staleLabel(e: Entry, now: Date, tz = "UTC"): string | null {
  const days = FRESH_FOR_DAYS[e.kind];
  if (days === undefined) return null;
  const stated = e.lastConfirmedAt ?? e.observedAt ?? e.createdAt;
  if (now.getTime() - Date.parse(stated) <= days * DAY_MS) return null;
  const w = wallDate(new Date(stated), tz);
  return `possibly outdated (stated ${w.y}-${String(w.m).padStart(2, "0")}-${String(w.d).padStart(2, "0")})`;
}

function cost(r: RecallResult): number {
  return estimateTokens(r.content) + estimateTokens(r.path) + (r.context ? estimateTokens(r.context) : 0) + 4;
}

export function pack(results: RecallResult[], budget: number): RecallResult[] {
  const out: RecallResult[] = [];
  let used = 0;
  for (const r of results) {
    const c = cost(r);
    if (used + c > budget) continue;
    used += c;
    out.push(r);
  }
  return out;
}

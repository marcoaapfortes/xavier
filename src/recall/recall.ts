import { parseTimeRange, type TimeRange } from "../core/time.js";
import type { RecallResult } from "../core/types.js";
import { jsonList } from "../core/util.js";
import { keywords } from "../proactive/gate.js";
import type { StoreContext } from "../storage/entries.js";
import { FORGOTTEN } from "../storage/forget.js";
import {
  candidatePrior,
  FRESH_FOR_DAYS,
  MAX_QUERY_TERMS,
  mmr,
  pack,
  RANKING,
  staleLabel,
  toResult,
  type Candidate,
} from "./recall-score.js";
import {
  chapterByName,
  chaptersOf,
  pairOutcomes,
  subjectTimezone,
  subjectTimezones,
  understand,
} from "./recall-query.js";
import { byEntity, byVector, fullText, inChapter, inRange, journal, trigram } from "./recall-sources.js";

export { FRESH_FOR_DAYS, RANKING, staleLabel, subjectTimezone, subjectTimezones };

export interface RecallOptions {
  /** The subject whose memory is searched; shared rows (no subject) are always included. */
  user?: string | null;
  /** `memory` (default) searches entries and the journal; `messages` searches raw transcripts (§4.2). */
  scope?: "memory" | "messages";
  /** Maximum results (§4.2: 8). */
  k?: number;
  /** Token budget for the packed results (§4.2: 800). */
  budget?: number;
  /** §3.10: only what was learned in this chapter, by label. Empty string filters nothing. */
  chapter?: string;
}

const EXCERPT_CHARS = 300;

/**
 * The §4.2 pipeline: understand → candidates (full text, trigram, entities, journal,
 * and the asked-for time range) restricted to the subject's active, unexpired rows →
 * RRF → time filter or boost → priors → MMR → pack. With `embed` set, a vector list
 * joins the fusion like any other.
 */
export async function recall(ctx: StoreContext, query: string, opts: RecallOptions = {}): Promise<RecallResult[]> {
  const now = ctx.now();
  const subject = opts.user ?? null;
  const k = opts.k ?? RANKING.k;
  const budget = opts.budget ?? RANKING.budget;
  if (opts.scope === "messages") return searchMessages(ctx, query, subject, now, k, budget);

  const q = await understand(ctx, query, subject, now);
  const chapterId = opts.chapter ? await chapterByName(ctx, subject, opts.chapter) : undefined;
  if (opts.chapter && !chapterId) return [];
  if (!q.terms.length && !q.range && !chapterId) return [];

  const none = Promise.resolve([] as Candidate[]);
  const on = RANKING.stages;
  const lists = await Promise.all([
    on.fullText ? fullText(ctx, q, subject, now) : none,
    on.trigram ? trigram(ctx, q, subject, now) : none,
    on.entities ? byEntity(ctx, q, subject, now) : none,
    on.journal ? journal(ctx, q, subject, now) : none,
    q.range?.mode === "filter" ? inRange(ctx, q.range, subject, now) : none,
    chapterId ? inChapter(ctx, chapterId, subject, now) : none,
    on.vectors && ctx.vectors && q.terms.length ? byVector(ctx, query, subject, now) : none,
  ]);

  const fused = new Map<string, Candidate>();
  for (const list of lists) {
    list.forEach((c, rank) => {
      const seen = fused.get(c.key);
      const add = 1 / (RANKING.rrfK + rank + 1);
      if (seen) seen.rrf += add;
      else fused.set(c.key, { ...c, rrf: add });
    });
  }

  let pool = [...fused.values()];
  if (chapterId) {
    const of = await chaptersOf(ctx, pool);
    pool = pool.filter((c) => of.get(c.key) === chapterId);
  }
  const range = q.range;
  let mode = range?.mode;
  if (range && mode === "filter") {
    const worded = new Set(lists.slice(0, 4).flatMap((list) => list.map((c) => c.key)));
    const kept = pool.filter((c) => within(c.observedAt, range));
    const matchesElsewhere = pool.some((c) => worded.has(c.key)) && !kept.some((c) => worded.has(c.key));
    if (kept.length && !matchesElsewhere) pool = kept;
    else mode = "boost";
  }
  const scored = pool.map((c) => {
    let score = c.rrf * candidatePrior(c, now);
    if (range && mode === "boost" && within(c.observedAt, range)) score *= RANKING.timeBoost;
    return { c, score };
  });
  scored.sort((a, b) => b.score - a.score);

  const picked = on.mmr ? mmr(scored, k) : scored.slice(0, k);
  const results = picked.map(({ c, score }) => toResult(c, score, q, now));
  await pairOutcomes(
    ctx,
    picked.map(({ c }) => c.entry),
    results,
  );
  return pack(results, budget);
}

function within(at: string, range: TimeRange): boolean {
  return at >= range.from && at < range.to;
}

async function searchMessages(
  ctx: StoreContext,
  query: string,
  subject: string | null,
  now: Date,
  k: number,
  budget: number,
): Promise<RecallResult[]> {
  if (!subject) return [];
  const words = [...keywords(query)].slice(0, MAX_QUERY_TERMS);
  const tz = await subjectTimezone(ctx, subject);
  const range = parseTimeRange(query, now, tz);
  if (!words.length && !range) return [];

  const has = words.map(() => "instr(lower(m.content), ?) > 0");
  const find = async (withinRange: TimeRange | null) =>
    (
      await ctx.db.execute(
        `SELECT m.id, m.session_id, m.role, m.content, m.created_at, ${has.length ? has.map((h) => `CASE WHEN ${h} THEN 1 ELSE 0 END`).join(" + ") : "0"} AS hits
           FROM sessions s CROSS JOIN messages m ON m.ns = s.ns AND m.session_id = s.session_id
          WHERE s.ns = ? AND s.subject = ? AND m.content <> ?
            ${has.length ? `AND (${has.join(" OR ")})` : ""}
            ${withinRange ? "AND m.created_at >= ? AND m.created_at < ?" : ""}
          ORDER BY hits DESC, m.created_at DESC LIMIT 200`,
        [...words, ctx.ns, subject, FORGOTTEN, ...words, ...(withinRange ? [withinRange.from, withinRange.to] : [])],
      )
    ).rows;
  let rows = await find(range?.mode === "filter" ? range : null);
  if (!rows.length && range?.mode === "filter" && words.length) rows = await find(null);

  const scored = rows.map((row, i) => ({
    row,
    content: String(row.content),
    score: Number(row.hits) + 1 / (RANKING.rrfK + i + 1),
  }));

  return pack(
    scored.slice(0, k).map(({ row, content, score }) => ({
      id: String(row.id),
      path: `messages/${String(row.session_id)}`,
      source: "message" as const,
      user: subject,
      kind: "message" as const,
      content: excerpt(`${String(row.role)}: ${content}`, words),
      observedAt: String(row.created_at),
      context: null,
      stale: null,
      score,
    })),
    budget,
  );
}

function excerpt(text: string, words: string[]): string {
  if (text.length <= EXCERPT_CHARS) return text;
  const lower = text.toLowerCase();
  const at = Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0), text.length);
  const start = Math.max(0, Math.min(at - EXCERPT_CHARS / 3, text.length - EXCERPT_CHARS));
  const s = Math.floor(start);
  return `${s > 0 ? "…" : ""}${text.slice(s, s + EXCERPT_CHARS)}${s + EXCERPT_CHARS < text.length ? "…" : ""}`;
}

/** §4.6: recall telemetry, written in the background after results are returned. */
export async function recordRecall(ctx: StoreContext, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await ctx.db.execute(
    `UPDATE entries SET last_recalled_at = ?, recall_count = recall_count + 1
      WHERE ns = ? AND id IN (SELECT value FROM json_each(?))`,
    [ctx.now().toISOString(), ctx.ns, jsonList(ids)],
  );
}

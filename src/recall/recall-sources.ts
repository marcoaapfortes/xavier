import type { TimeRange } from "../core/time.js";
import type { Author, JournalType } from "../core/types.js";
import { jsonList } from "../core/util.js";
import type { Row } from "../storage/driver.js";
import type { StoreContext } from "../storage/entries.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import { fullTextMatch } from "../storage/fulltext.js";
import { journalPath, RANKING, type Candidate, type Understood } from "./recall-score.js";

const ENTRY_ACTIVE = `e.ns = ? AND e.status = 'active' AND (e.expires_at IS NULL OR e.expires_at > ?) AND e.kind <> 'rapport'`;
const BASE = `${ENTRY_ACTIVE} AND (e.subject IS NULL OR e.subject = ?)`;

const JOURNAL_COLUMNS = "j.id, j.subject, j.type, j.content, j.author, j.created_at";

const JOURNAL_ACTIVE = `j.ns = ? AND j.archived_at IS NULL AND j.type <> 'proposal'
  AND NOT (j.type = 'open_thread' AND j.holder = 'agent') AND (j.expires_at IS NULL OR j.expires_at > ?)`;
const JOURNAL_BASE = `${JOURNAL_ACTIVE} AND (j.subject IS NULL OR j.subject = ?)`;

function entryCandidate(row: Row): Candidate {
  const entry = rowToEntry(row);
  return {
    key: entry.id,
    source: "entry",
    entry,
    path: entry.path,
    user: entry.user,
    kind: entry.kind,
    content: entry.content,
    author: entry.author,
    observedAt: entry.observedAt ?? entry.createdAt,
    rrf: 0,
  };
}

function journalCandidate(row: Row, tz: string): Candidate {
  const createdAt = String(row.created_at);
  return {
    key: String(row.id),
    source: "journal",
    entry: null,
    path: journalPath(createdAt, tz),
    user: typeof row.subject === "string" ? row.subject : null,
    kind: String(row.type) as JournalType,
    content: String(row.content),
    author: String(row.author) as Author,
    observedAt: createdAt,
    rrf: 0,
  };
}

async function ftsEntries(
  ctx: StoreContext,
  table: "entries_fts" | "entries_trigram",
  words: string[],
  subject: string | null,
  now: Date,
  limit: number,
): Promise<Candidate[]> {
  const match = fullTextMatch(ctx.db, table, words);
  const { rows } = await ctx.db.execute(
    `SELECT ${ENTRY_SELECT} FROM ${match.from} WHERE ${match.where} AND ${BASE} ORDER BY ${match.order} LIMIT ?`,
    [...match.params, ctx.ns, now.toISOString(), subject, limit],
  );
  return rows.map(entryCandidate);
}

export async function fullText(
  ctx: StoreContext,
  q: Understood,
  subject: string | null,
  now: Date,
): Promise<Candidate[]> {
  if (!q.terms.length) return [];
  return ftsEntries(ctx, "entries_fts", q.words, subject, now, RANKING.candidates);
}

export async function trigram(
  ctx: StoreContext,
  q: Understood,
  subject: string | null,
  now: Date,
): Promise<Candidate[]> {
  const long = q.words.filter((t) => Array.from(t).length >= RANKING.trigramMinChars);
  if (!long.length) return [];
  return ftsEntries(ctx, "entries_trigram", long, subject, now, RANKING.trigramCandidates);
}

export async function byVector(
  ctx: StoreContext,
  query: string,
  subject: string | null,
  now: Date,
): Promise<Candidate[]> {
  if (!ctx.vectors) return [];
  const ids = await ctx.vectors.search(query, subject, RANKING.vectorCandidates);
  if (!ids.length) return [];
  const { rows } = await ctx.db.execute(
    `SELECT ${ENTRY_SELECT} FROM entries e WHERE e.id IN (SELECT value FROM json_each(?)) AND ${BASE}`,
    [jsonList(ids), ctx.ns, now.toISOString(), subject],
  );
  const rank = new Map(ids.map((id, i) => [id, i]));
  return rows.map(entryCandidate).sort((a, b) => (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0));
}

export async function byEntity(
  ctx: StoreContext,
  q: Understood,
  subject: string | null,
  now: Date,
): Promise<Candidate[]> {
  if (!q.names.length && !q.paths.length) return [];
  const namesJson = jsonList(q.names);
  const pathsJson = jsonList(q.paths);
  const iso = now.toISOString();
  const arm = (scope: string) =>
    `SELECT ${ENTRY_SELECT},
            (SELECT count(*) FROM json_each(e.entities) WHERE lower(value) IN (SELECT value FROM json_each(?)))
              + CASE WHEN e.path IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END AS hits
       FROM entries e
      WHERE ${ENTRY_ACTIVE} AND ${scope} AND (e.entities <> '[]' OR e.path IN (SELECT value FROM json_each(?)))`;
  const inner =
    subject !== null ? `${arm("e.subject = ?")} UNION ALL ${arm("e.subject IS NULL")}` : arm("e.subject IS NULL");
  const params =
    subject !== null
      ? [namesJson, pathsJson, ctx.ns, iso, subject, pathsJson, namesJson, pathsJson, ctx.ns, iso, pathsJson]
      : [namesJson, pathsJson, ctx.ns, iso, pathsJson];
  const { rows } = await ctx.db.execute(
    `SELECT * FROM (${inner}) found WHERE hits > 0 ORDER BY hits DESC, coalesce(observed_at, created_at) DESC LIMIT ?`,
    [...params, RANKING.entityCandidates],
  );
  return rows.map(entryCandidate);
}

export async function journal(
  ctx: StoreContext,
  q: Understood,
  subject: string | null,
  now: Date,
): Promise<Candidate[]> {
  if (!q.terms.length) return [];
  const match = fullTextMatch(ctx.db, "journal_fts", q.terms);
  const { rows } = await ctx.db.execute(
    `SELECT ${JOURNAL_COLUMNS} FROM ${match.from} WHERE ${match.where} AND ${JOURNAL_BASE} ORDER BY ${match.order} LIMIT ?`,
    [...match.params, ctx.ns, now.toISOString(), subject, RANKING.journalCandidates],
  );
  return rows.map((r) => journalCandidate(r, q.tz));
}

async function queryEntriesAndJournal(
  ctx: StoreContext,
  subject: string | null,
  now: Date,
  entryWhere: string,
  entryParams: unknown[],
  journalWhere: string,
  journalParams: unknown[],
): Promise<Candidate[]> {
  const iso = now.toISOString();
  const eArm = (scope: string) =>
    `SELECT ${ENTRY_SELECT} FROM entries e WHERE ${ENTRY_ACTIVE} AND ${scope} AND ${entryWhere}`;
  const jArm = (scope: string) =>
    `SELECT ${JOURNAL_COLUMNS} FROM journal j WHERE ${JOURNAL_ACTIVE} AND ${scope} AND ${journalWhere}`;
  const eSql =
    subject !== null
      ? `SELECT * FROM (${eArm("e.subject = ?")} UNION ALL ${eArm("e.subject IS NULL")}) found ORDER BY coalesce(observed_at, created_at) DESC LIMIT ?`
      : `${eArm("e.subject IS NULL")} ORDER BY coalesce(e.observed_at, e.created_at) DESC LIMIT ?`;
  const jSql =
    subject !== null
      ? `SELECT * FROM (${jArm("j.subject = ?")} UNION ALL ${jArm("j.subject IS NULL")}) found ORDER BY created_at DESC LIMIT ?`
      : `${jArm("j.subject IS NULL")} ORDER BY j.created_at DESC LIMIT ?`;
  const [entries, notes] = await Promise.all([
    ctx.db.execute(
      eSql,
      subject !== null
        ? [ctx.ns, iso, subject, ...entryParams, ctx.ns, iso, ...entryParams, RANKING.timeCandidates]
        : [ctx.ns, iso, ...entryParams, RANKING.timeCandidates],
    ),
    ctx.db.execute(
      jSql,
      subject !== null
        ? [ctx.ns, iso, subject, ...journalParams, ctx.ns, iso, ...journalParams, RANKING.timeCandidates]
        : [ctx.ns, iso, ...journalParams, RANKING.timeCandidates],
    ),
  ]);
  return [...entries.rows.map(entryCandidate), ...notes.rows.map((r) => journalCandidate(r, "UTC"))]
    .sort((a, b) => b.observedAt.localeCompare(a.observedAt))
    .slice(0, RANKING.timeCandidates);
}

export async function inRange(
  ctx: StoreContext,
  range: TimeRange,
  subject: string | null,
  now: Date,
): Promise<Candidate[]> {
  return queryEntriesAndJournal(
    ctx,
    subject,
    now,
    "coalesce(e.observed_at, e.created_at) >= ? AND coalesce(e.observed_at, e.created_at) < ?",
    [range.from, range.to],
    "j.created_at >= ? AND j.created_at < ?",
    [range.from, range.to],
  );
}

export async function inChapter(
  ctx: StoreContext,
  chapterId: string,
  subject: string | null,
  now: Date,
): Promise<Candidate[]> {
  return queryEntriesAndJournal(ctx, subject, now, "e.chapter_id = ?", [chapterId], "j.chapter_id = ?", [chapterId]);
}

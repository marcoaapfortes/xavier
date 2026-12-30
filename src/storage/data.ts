import { ENTRY_SELECT, rowToEntry } from "./entry-row.js";
import { ValidationError } from "../core/errors.js";
import { subjectTimezone, subjectTimezones } from "../recall/recall.js";
import { isJournalPath, readPath } from "../recall/render.js";
import type { Runtime } from "../core/runtime.js";
import { MAX_REVIEW_FAILURES } from "../agent/sessions.js";
import { ymd } from "../core/time.js";
import {
  AUTHORS,
  KINDS,
  type Author,
  type Confidence,
  type Entry,
  type EntryStatus,
  type Kind,
} from "../core/types.js";

const MAX_PAGE = 200;
const STATUSES: readonly EntryStatus[] = ["active", "superseded", "archived"];
const DAY_MS = 86_400_000;

/** One entry, ready to show: no joins, no internal codes (§5.4). */
export interface Item {
  id: string;
  text: string;
  kind: Kind;
  status: EntryStatus;
  author: Author;
  agentId: string | null;
  user: string | null;
  path: string;
  /** `explicit` (said) or `inferred` (deduced, waiting for approval). */
  basis: Entry["basis"];
  quote: string | null;
  confidence: Confidence | null;
  /** When it was said or happened, ISO. */
  observedAt: string | null;
  /** The subject's timezone, for showing `observedAt` as they would. */
  timezone: string;
  createdAt: string;
  updatedAt: string;
  archivedReason: string | null;
  links: {
    /** Older versions this one replaced. */
    supersedes: string[];
    supersededBy: string | null;
    premises: string[];
    outcomeOf: string | null;
    /** Signal keys this entry justifies right now. */
    signals: string[];
  };
}

export interface Page<T> {
  items: T[];
  /** Pass back for the next page; `null` at the end. */
  cursor: string | null;
}

export interface SubjectSummary {
  id: string;
  timezone: string | null;
  locale: string | null;
  /** Active entries. */
  entries: number;
  /** The latest entry change or message, ISO. */
  lastActivityAt: string | null;
}

export interface BrowseOptions {
  user?: string | null;
  path?: string;
  kind?: Kind;
  status?: EntryStatus;
  author?: Author;
  agentId?: string;
  /** Plain text the entry contains, without case. */
  query?: string;
  cursor?: string | null;
  limit?: number;
}

export interface Stats {
  user: string | null;
  entries: { byKind: Partial<Record<Kind, number>>; byStatus: Partial<Record<EntryStatus, number>> };
  openCommitments: number;
  pendingInferences: number;
  activeWatches: number;
  /** The newest session summary, ISO. */
  lastReviewAt: string | null;
  quarantinedSessions: number;
  /** Model tokens used in the last 30 days, across the namespace (limits are counted that way). */
  tokens30d: number;
}

export async function listSubjects(
  rt: Runtime,
  opts: { query?: string; cursor?: string | null; limit?: number } = {},
): Promise<Page<SubjectSummary>> {
  const { db, ns } = rt.ctx;
  const limit = pageSize(opts.limit);
  const { rows } = await db.execute(
    `WITH ids AS (
       SELECT subject AS id FROM subjects WHERE ns = ? AND merged_into IS NULL
       UNION SELECT subject FROM entries WHERE ns = ? AND subject IS NOT NULL
       UNION SELECT subject FROM sessions WHERE ns = ?
     )
     SELECT ids.id, s.timezone, s.locale, s.merged_into,
            (SELECT COUNT(*) FROM entries e WHERE e.ns = ids_ns.ns AND e.subject = ids.id AND e.status = 'active') AS entries,
            (SELECT max(updated_at) FROM entries e WHERE e.ns = ids_ns.ns AND e.subject = ids.id) AS last_update,
            (SELECT max(last_message_at) FROM sessions x WHERE x.ns = ids_ns.ns AND x.subject = ids.id) AS last_message
       FROM ids CROSS JOIN (SELECT ? AS ns) ids_ns LEFT JOIN subjects s ON s.ns = ids_ns.ns AND s.subject = ids.id
      WHERE ids.id > ? AND instr(lower(ids.id), lower(?)) > 0 AND s.merged_into IS NULL
      ORDER BY ids.id LIMIT ?`,
    [ns, ns, ns, ns, opts.cursor ?? "", opts.query ?? "", limit + 1],
  );
  const items = rows.slice(0, limit).map((r) => ({
    id: String(r.id),
    timezone: typeof r.timezone === "string" ? r.timezone : null,
    locale: typeof r.locale === "string" ? r.locale : null,
    entries: Number(r.entries),
    lastActivityAt:
      [r.last_update, r.last_message]
        .filter((at) => typeof at === "string")
        .sort()
        .at(-1) ?? null,
  }));
  const last = items.at(-1);
  return { items, cursor: rows.length > limit && last ? last.id : null };
}

/** Entries, newest first, filtered; every status unless one is asked for. */
export async function browse(rt: Runtime, opts: BrowseOptions = {}): Promise<Page<Item>> {
  const { db, ns } = rt.ctx;
  const limit = pageSize(opts.limit);
  if (opts.kind && !KINDS.includes(opts.kind)) throw new ValidationError([`unknown kind: ${opts.kind}`]);
  if (opts.status && !STATUSES.includes(opts.status)) throw new ValidationError([`unknown status: ${opts.status}`]);
  if (opts.author && !AUTHORS.includes(opts.author)) throw new ValidationError([`unknown author: ${opts.author}`]);
  const where = ["e.ns = ?"];
  const params: unknown[] = [ns];
  const add = (sql: string, value: unknown) => {
    where.push(sql);
    params.push(value);
  };
  if (opts.user !== undefined) add("e.subject IS NOT DISTINCT FROM ?", opts.user);
  if (opts.path) add("e.path = ?", opts.path);
  if (opts.kind) add("e.kind = ?", opts.kind);
  if (opts.status) add("e.status = ?", opts.status);
  if (opts.author) add("e.author = ?", opts.author);
  if (opts.agentId) add("e.agent_id = ?", opts.agentId);
  if (opts.query) add("instr(lower(e.content), lower(?)) > 0", opts.query);
  if (opts.cursor) {
    const seq = Number(opts.cursor);
    if (!Number.isInteger(seq)) throw new ValidationError(["cursor is the value returned by the previous page"]);
    add("e.seq < ?", seq);
  }
  const { rows } = await db.execute(
    `SELECT ${ENTRY_SELECT}, e.seq AS page_seq FROM entries e WHERE ${where.join(" AND ")} ORDER BY e.seq DESC LIMIT ?`,
    [...params, limit + 1],
  );
  const page = rows.slice(0, limit);
  const items = await toItems(rt, page.map(rowToEntry));
  const last = page.at(-1);
  return { items, cursor: rows.length > limit && last ? String(last.page_seq) : null };
}

async function toItems(rt: Runtime, entries: Entry[]): Promise<Item[]> {
  if (!entries.length) return [];
  const { db, ns } = rt.ctx;
  const ids = JSON.stringify(entries.map((e) => e.id));
  const [{ rows: older }, { rows: signals }, zones] = await Promise.all([
    db.execute(
      "SELECT id, superseded_by FROM entries WHERE ns = ? AND superseded_by IN (SELECT value FROM json_each(?))",
      [ns, ids],
    ),
    db.execute(
      "SELECT key, source_entry_id FROM signals WHERE ns = ? AND status IN ('provisional', 'active') AND source_entry_id IN (SELECT value FROM json_each(?)) ORDER BY key",
      [ns, ids],
    ),
    subjectTimezones(
      rt.ctx,
      entries.map((e) => e.user),
    ),
  ]);
  return entries.map((e) => ({
    id: e.id,
    text: e.content,
    kind: e.kind,
    status: e.status,
    author: e.author,
    agentId: e.agentId,
    user: e.user,
    path: e.path,
    basis: e.basis,
    quote: e.quote,
    confidence: e.confidence,
    observedAt: e.observedAt,
    timezone: (e.user ? zones.get(e.user) : undefined) ?? "UTC",
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    archivedReason: e.archivedReason,
    links: {
      supersedes: older.filter((r) => r.superseded_by === e.id).map((r) => String(r.id)),
      supersededBy: e.supersededBy,
      premises: e.premiseIds,
      outcomeOf: e.outcomeOf,
      signals: signals.filter((r) => r.source_entry_id === e.id).map((r) => String(r.key)),
    },
  }));
}

export async function stats(rt: Runtime, opts: { user?: string | null } = {}): Promise<Stats> {
  const { db, ns } = rt.ctx;
  const subject = opts.user ?? null;
  const scoped = subject === null ? "" : " AND subject = ?";
  const p = (...rest: unknown[]) => (subject === null ? [ns, ...rest] : [ns, subject, ...rest]);
  const now = rt.ctx.now();
  const [counts, open, review, quarantined, tokens, watches] = await Promise.all([
    db.execute(`SELECT kind, status, COUNT(*) AS n FROM entries WHERE ns = ?${scoped} GROUP BY kind, status`, p()),
    db.execute(
      `SELECT
         SUM(CASE WHEN kind = 'commitment' AND status = 'active' AND coalesce(loop_state, 'open') = 'open' THEN 1 ELSE 0 END) AS commitments,
         SUM(CASE WHEN status = 'active' AND basis = 'inferred' AND kind <> 'watch' THEN 1 ELSE 0 END) AS inferred
       FROM entries WHERE ns = ?${scoped}`,
      p(),
    ),
    db.execute(`SELECT max(created_at) AS at FROM journal WHERE ns = ?${scoped} AND type = 'session_summary'`, p()),
    db.execute(
      `SELECT COUNT(*) AS n FROM sessions WHERE ns = ?${scoped} AND review_failures >= ?`,
      p(MAX_REVIEW_FAILURES),
    ),
    db.execute("SELECT key, value FROM xavier_meta WHERE key >= ? AND key <= ?", [
      `tokens:${ns}:${new Date(now.getTime() - 29 * DAY_MS).toISOString().slice(0, 10)}`,
      `tokens:${ns}:${now.toISOString().slice(0, 10)}`,
    ]),
    db.execute(`SELECT COUNT(*) AS n FROM watch_state WHERE ns = ?${scoped} AND stop_reason IS NULL`, p()),
  ]);
  const byKind: Partial<Record<Kind, number>> = {};
  const byStatus: Partial<Record<EntryStatus, number>> = {};
  for (const r of counts.rows) {
    const n = Number(r.n);
    if (r.status === "active") byKind[r.kind as Kind] = (byKind[r.kind as Kind] ?? 0) + n;
    byStatus[r.status as EntryStatus] = (byStatus[r.status as EntryStatus] ?? 0) + n;
  }
  return {
    user: subject,
    entries: { byKind, byStatus },
    openCommitments: Number(open.rows[0]?.commitments ?? 0),
    pendingInferences: Number(open.rows[0]?.inferred ?? 0),
    activeWatches: Number(watches.rows[0]?.n ?? 0),
    lastReviewAt: typeof review.rows[0]?.at === "string" && review.rows[0].at ? review.rows[0].at : null,
    quarantinedSessions: Number(quarantined.rows[0]?.n ?? 0),
    tokens30d: tokens.rows
      .filter((r) => /^tokens:.+:\d{4}-\d{2}-\d{2}$/.test(String(r.key)))
      .reduce((sum, r) => sum + Number(r.value), 0),
  };
}

/** The files of the Markdown view that have something in them for `subject` (§2.1). */
export async function listPaths(rt: Runtime, subject: string | null): Promise<string[]> {
  const { db, ns } = rt.ctx;
  const iso = rt.ctx.now().toISOString();
  const active = "ns = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)";
  const jBase = "SELECT created_at FROM journal WHERE ns = ? AND archived_at IS NULL AND type <> 'proposal'";
  const [{ rows }, tz, { rows: journal }] = await Promise.all([
    subject !== null
      ? db.execute(
          `SELECT path FROM entries WHERE ${active} AND subject = ?
           UNION SELECT path FROM entries WHERE ${active} AND subject IS NULL AND path = 'MEMORY.md' ORDER BY path`,
          [ns, iso, subject, ns, iso],
        )
      : db.execute(`SELECT DISTINCT path FROM entries WHERE ${active} AND subject IS NULL ORDER BY path`, [ns, iso]),
    subjectTimezone(rt.ctx, subject),
    subject !== null
      ? db.execute(`${jBase} AND subject = ? UNION ALL ${jBase} AND subject IS NULL`, [ns, subject, ns])
      : db.execute(`${jBase} AND subject IS NULL`, [ns]),
  ]);
  const months = new Set(journal.map((r) => `journal/${ymd(String(r.created_at), tz).slice(0, 7)}.md`));
  return [...rows.map((r) => String(r.path)), ...[...months].sort()];
}

/** Every file of the subject's Markdown view; writing them anywhere is the caller's job (§5). */
export async function exportFiles(rt: Runtime, subject: string): Promise<{ path: string; content: string }[]> {
  if (!subject) throw new ValidationError(["export() needs the user"]);
  const paths = await listPaths(rt, subject);
  return Promise.all(
    paths.map(async (path) => ({
      path,
      content: await readPath(rt.ctx, path, {
        user: isJournalPath(path) || !path.startsWith("peers/") ? subject : undefined,
      }),
    })),
  );
}

function pageSize(limit: number | undefined): number {
  return Math.max(1, Math.min(limit ?? 50, MAX_PAGE));
}

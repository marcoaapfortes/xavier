import type { Row, Stmt } from "./driver.js";
import type { StoreContext } from "./entries.js";
import { ValidationError } from "../core/errors.js";
import type { Actor, Chapter } from "../core/types.js";
import { newId } from "../core/util.js";

const MAX_CHAPTER_CHARS = 40;

const CHAPTER_COLUMNS = "id, subject, label, started_at, ended_at, author, created_at, updated_at";

/** The subject's open chapter, if any (the partial index keeps it at most one). */
export async function currentChapter(ctx: StoreContext, subject: string): Promise<Chapter | undefined> {
  const { rows } = await ctx.db.execute(
    `SELECT ${CHAPTER_COLUMNS} FROM chapters WHERE ns = ? AND subject = ? AND ended_at IS NULL`,
    [ctx.ns, subject],
  );
  const r = rows[0];
  return r ? rowToChapter(r) : undefined;
}

/** Closes the open chapter, if any, and opens `label` in its place. */
export async function openChapter(
  ctx: StoreContext,
  subject: string,
  label: string,
  actor: Actor,
): Promise<{ chapter: Chapter; closed?: Chapter }> {
  const built = await openChapterStmts(ctx, subject, label, actor);
  await ctx.db.batch(built.stmts);
  return { chapter: built.chapter, closed: built.closed };
}

/** Ends the open chapter, with no successor: the subject said the period is over. */
export async function closeCurrentChapter(ctx: StoreContext, subject: string): Promise<Chapter | undefined> {
  const above = await currentChapter(ctx, subject);
  if (!above) return undefined;
  await ctx.db.batch(await closeChapterStmts(ctx, subject, above.id));
  return above;
}

/**
 * The statements that open a chapter, for the reviewer to fold into its one batch (§3.5).
 * The close of the current chapter and the insert commit or fail together; when the close
 * misses, the partial index refuses the second open row.
 */
export async function openChapterStmts(
  ctx: StoreContext,
  subject: string,
  label: string,
  actor: Actor,
): Promise<{ stmts: Stmt[]; chapter: Chapter; closed?: Chapter }> {
  const text = label.trim();
  if (!text) throw new ValidationError(["label is empty"]);
  if (text.length > MAX_CHAPTER_CHARS)
    throw new ValidationError([`label is longer than ${MAX_CHAPTER_CHARS} characters`]);
  const at = ctx.now();
  const iso = at.toISOString();
  const closed = await currentChapter(ctx, subject);
  const chapter: Chapter = {
    id: newId("ch", at),
    user: subject,
    label: text,
    startedAt: iso,
    endedAt: null,
    author: actor.author,
    createdAt: iso,
    updatedAt: iso,
  };
  const stmts: Stmt[] = [];
  if (closed) {
    stmts.push({
      sql: "UPDATE chapters SET ended_at = ?, updated_at = ? WHERE ns = ? AND id = ? AND ended_at IS NULL",
      params: [iso, iso, ctx.ns, closed.id],
    });
  }
  stmts.push({
    sql: "INSERT INTO chapters (id, ns, subject, label, started_at, ended_at, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    params: [
      chapter.id,
      ctx.ns,
      subject,
      chapter.label,
      chapter.startedAt,
      chapter.endedAt,
      chapter.author,
      chapter.createdAt,
      chapter.updatedAt,
    ],
  });
  return { stmts, chapter, closed: closed ? { ...closed, endedAt: iso, updatedAt: iso } : undefined };
}

/** §3.10: the statements that end one chapter. Fails when it is not the subject's open one. */
export async function closeChapterStmts(ctx: StoreContext, subject: string, id: string): Promise<Stmt[]> {
  const at = ctx.now().toISOString();
  const open = "ns = ? AND subject = ? AND id = ? AND ended_at IS NULL";
  const params = [ctx.ns, subject, id];
  const { rows } = await ctx.db.execute(`SELECT 1 FROM chapters WHERE ${open}`, params);
  if (!rows[0]) throw new ValidationError([`no open chapter ${id} for this subject`]);
  return [
    { sql: `INSERT INTO cas_guard (ok) SELECT COUNT(*) FROM chapters WHERE ${open}`, params },
    { sql: `UPDATE chapters SET ended_at = ?, updated_at = ? WHERE ${open}`, params: [at, at, ...params] },
  ];
}

function rowToChapter(r: Row): Chapter {
  return {
    id: String(r.id),
    user: String(r.subject),
    label: String(r.label),
    startedAt: String(r.started_at),
    endedAt: typeof r.ended_at === "string" ? r.ended_at : null,
    author: String(r.author) as Chapter["author"],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

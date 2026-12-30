import { jsonList, normalizeText } from "../core/util.js";
import type { Stmt } from "./driver.js";
import type { StoreContext } from "./entries-checks.js";

/** A suggestion nobody decided on within this many days expires (§3.6). */
export const SUGGESTION_DAYS = 14;
/** How a suggestion ends; a closed row stays as a tombstone so the same fact is not suggested again. */
export type SuggestionEnd = "accepted" | "rejected" | "duplicate" | "expired";

const EVIDENCE = "\nEvidence: ";
const DAY_MS = 86_400_000;

export interface Suggestion {
  id: string;
  agentId: string | null;
  text: string;
  evidence: string;
  createdAt: string;
  end: SuggestionEnd | null;
  reason: string | null;
}

/** The journal content of a suggestion: the fact, then its evidence. */
export function suggestionContent(text: string, evidence: string): string {
  return `${text}${EVIDENCE}${evidence}`;
}

function toSuggestion(r: Record<string, unknown>): Suggestion {
  const content = String(r.content);
  const at = content.indexOf(EVIDENCE);
  const [end, ...why] = typeof r.closed_reason === "string" ? r.closed_reason.split(": ") : [];
  return {
    id: String(r.id),
    agentId: typeof r.agent_id === "string" ? r.agent_id : null,
    text: at < 0 ? content : content.slice(0, at),
    evidence: at < 0 ? "" : content.slice(at + EVIDENCE.length),
    createdAt: String(r.created_at),
    end: r.archived_at == null ? null : ((end ?? "expired") as SuggestionEnd),
    reason: why.length ? why.join(": ") : null,
  };
}

const COLUMNS = "id, agent_id, content, created_at, archived_at, closed_reason";

/** Open suggestions about one user, oldest first. */
export async function pendingSuggestions(ctx: StoreContext, user: string, limit: number): Promise<Suggestion[]> {
  const { rows } = await ctx.db.execute(
    `SELECT ${COLUMNS} FROM journal WHERE ns = ? AND subject = ? AND type = 'proposal' AND archived_at IS NULL
      ORDER BY created_at, seq LIMIT ?`,
    [ctx.ns, user, limit],
  );
  return rows.map(toSuggestion);
}

export async function getSuggestion(ctx: StoreContext, id: string): Promise<Suggestion | undefined> {
  const { rows } = await ctx.db.execute(
    `SELECT ${COLUMNS} FROM journal WHERE ns = ? AND id = ? AND type = 'proposal'`,
    [ctx.ns, id],
  );
  return rows[0] ? toSuggestion(rows[0]) : undefined;
}

/** The newest earlier suggestion of the same fact about this user, open or closed. */
export async function priorSuggestion(ctx: StoreContext, user: string, text: string): Promise<Suggestion | undefined> {
  const want = normalizeText(text);
  const { rows } = await ctx.db.execute(
    `SELECT ${COLUMNS} FROM journal WHERE ns = ? AND subject = ? AND type = 'proposal' ORDER BY created_at DESC LIMIT 500`,
    [ctx.ns, user],
  );
  return rows.map(toSuggestion).find((s) => normalizeText(s.text) === want);
}

/** Closes an open suggestion; the guard fails the whole batch if another run closed it first. */
export function closeSuggestionStmts(
  ctx: StoreContext,
  id: string,
  end: SuggestionEnd,
  reason: string | null,
  entryId: string | null = null,
): Stmt[] {
  const open = "ns = ? AND id = ? AND type = 'proposal' AND archived_at IS NULL";
  return [
    { sql: `INSERT INTO cas_guard (ok) SELECT COUNT(*) FROM journal WHERE ${open}`, params: [ctx.ns, id] },
    {
      sql: `UPDATE journal SET archived_at = ?, closed_reason = ?, replaced_by = ? WHERE ${open}`,
      params: [ctx.now().toISOString(), reason ? `${end}: ${reason}` : end, entryId, ctx.ns, id],
    },
  ];
}

/** Expires suggestions left undecided for SUGGESTION_DAYS, for every user. */
export function expireSuggestionsStmt(ctx: StoreContext): Stmt {
  const now = ctx.now();
  return {
    sql: `UPDATE journal SET archived_at = ?, closed_reason = 'expired'
           WHERE ns = ? AND type = 'proposal' AND archived_at IS NULL AND created_at < ?`,
    params: [now.toISOString(), ctx.ns, new Date(now.getTime() - SUGGESTION_DAYS * DAY_MS).toISOString()],
  };
}

export async function expireSuggestions(ctx: StoreContext): Promise<void> {
  const { sql, params } = expireSuggestionsStmt(ctx);
  await ctx.db.execute(sql, params);
}

/** Suggestion rows a forget must delete: the ones its facts came from, and any that say the same thing. */
export async function suggestionsAbout(
  ctx: StoreContext,
  entryIds: string[],
  users: string[],
  texts: string[],
): Promise<string[]> {
  if (!users.length) return [];
  const forbidden = new Set(texts.map((t) => normalizeText(t)).filter(Boolean));
  const { rows } = await ctx.db.execute(
    `SELECT ${COLUMNS}, replaced_by FROM journal
      WHERE ns = ? AND type = 'proposal' AND subject IN (SELECT value FROM json_each(?)) LIMIT 2000`,
    [ctx.ns, jsonList(users)],
  );
  return rows
    .filter((r) => entryIds.includes(String(r.replaced_by)) || forbidden.has(normalizeText(toSuggestion(r).text)))
    .map((r) => String(r.id));
}

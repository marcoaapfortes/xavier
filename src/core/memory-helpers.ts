import type { Message } from "../agent/sessions.js";
import { explainEntry } from "../agent/tools.js";
import { MAX_THREAD_CHARS, OPEN_THREAD_DAYS } from "../pipeline/reviewer.js";
import { occasions, PEER_CARD_MAX, rank, userRules, type Occasion } from "../recall/instructions.js";
import { DYNAMIC_KINDS, peerEntries } from "../recall/instructions-queries.js";
import { subjectTimezone } from "../recall/recall.js";
import { currentChapter } from "../storage/chapters.js";
import { cueList, relativeDateIssue, storedCues, type StoreContext } from "../storage/entries.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import { resolveSubject } from "../storage/subjects.js";
import { NotFoundError, ValidationError } from "./errors.js";
import type { Explanation, Profile } from "./memory-types.js";
import type { Runtime } from "./runtime.js";
import { OCCASION_TONES, type Actor, type Cues, type Entry, type OccasionTone } from "./types.js";
import { newId, randomHex } from "./util.js";

/** Longest journal note `remember` accepts. Notes are raw material for the reviewer, not facts. */
export const MAX_NOTE_CHARS = 1000;

export async function writeNote(
  ctx: StoreContext,
  text: string,
  opts: { user: string; actor?: Actor; sessionId?: string | null; cues?: Cues | null },
): Promise<{ id: string }> {
  const issues: string[] = [];
  if (typeof text !== "string" || !text.trim()) issues.push("text is empty");
  else if (text.length > MAX_NOTE_CHARS) issues.push(`text is longer than ${MAX_NOTE_CHARS} characters`);
  if (!opts.user) issues.push("user is required");
  const cues = opts.cues ? storedCues(opts.cues) : null;
  if (issues.length) throw new ValidationError(issues);
  const actor = opts.actor ?? { author: "lead" as const };
  const now = ctx.now();
  const id = newId("j", now);
  await ctx.db.execute(
    `INSERT INTO journal (id, ns, subject, type, content, session_id, author, agent_id, created_at, cues_json, chapter_id)
     VALUES (?, ?, ?, 'note', ?, ?, ?, ?, ?, ?, (SELECT c.id FROM chapters c WHERE c.ns = ? AND c.subject = ? AND c.ended_at IS NULL))`,
    [
      id,
      ctx.ns,
      opts.user,
      text.trim(),
      opts.sessionId ?? null,
      actor.author,
      actor.agentId ?? null,
      now.toISOString(),
      cues && cueList(cues).length ? JSON.stringify(cues) : null,
      ctx.ns,
      opts.user,
    ],
  );
  return { id };
}

export async function writeThread(
  ctx: StoreContext,
  text: string,
  opts: { user: string; actor?: Actor; sessionId?: string | null },
): Promise<{ id: string }> {
  const issues: string[] = [];
  if (typeof text !== "string" || !text.trim()) issues.push("text is empty");
  else if (text.length > MAX_THREAD_CHARS) issues.push(`text is longer than ${MAX_THREAD_CHARS} characters`);
  else {
    const relative = relativeDateIssue(text);
    if (relative) issues.push(relative);
  }
  if (!opts.user) issues.push("user is required");
  if (issues.length) throw new ValidationError(issues);
  const actor = opts.actor ?? { author: "lead" as const };
  const now = ctx.now();
  const id = newId("j", now);
  await ctx.db.execute(
    `INSERT INTO journal (id, ns, subject, type, content, session_id, author, agent_id, created_at, holder, expires_at, chapter_id)
     VALUES (?, ?, ?, 'open_thread', ?, ?, ?, ?, ?, 'agent', ?, (SELECT c.id FROM chapters c WHERE c.ns = ? AND c.subject = ? AND c.ended_at IS NULL))`,
    [
      id,
      ctx.ns,
      opts.user,
      text.trim(),
      opts.sessionId ?? null,
      actor.author,
      actor.agentId ?? null,
      now.toISOString(),
      new Date(now.getTime() + OPEN_THREAD_DAYS * 86_400_000).toISOString(),
      ctx.ns,
      opts.user,
    ],
  );
  return { id };
}

export async function listRules(rt: Runtime, subject: string): Promise<{ binding: Entry[]; candidates: Entry[] }> {
  const { rows } = await rt.ctx.db.execute(
    `SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.status = 'active' AND e.kind = 'instruction'
       AND e.rule_confirmed IS NULL AND (e.subject IS NULL OR e.subject = ?)`,
    [rt.ctx.ns, subject],
  );
  return { binding: rank(await userRules(rt, subject)), candidates: rank(rows.map(rowToEntry)) };
}

export async function buildProfile(rt: Runtime, subject: string): Promise<Profile> {
  if (!subject) throw new ValidationError(["profile() needs the user it is for"]);
  const id = await resolveSubject(rt.ctx, subject);
  const [rules, peer, chapter] = await Promise.all([
    userRules(rt, id),
    peerEntries(rt, id),
    currentChapter(rt.ctx, id),
  ]);
  const card = rank(peer.filter((e) => e.ruleConfirmed === null)).slice(0, PEER_CARD_MAX);
  return {
    static: card.filter((e) => !DYNAMIC_KINDS.includes(e.kind)),
    dynamic: card.filter((e) => DYNAMIC_KINDS.includes(e.kind)),
    rules: rank(rules),
    chapter: chapter ?? null,
  };
}

export function listOccasions(
  rt: Runtime,
  subject: string,
  opts?: { days?: number; tones?: OccasionTone[] },
): Promise<Occasion[]> {
  if (!subject) throw new ValidationError(["upcoming() needs the user they are for"]);
  const days = opts?.days ?? 30;
  if (!Number.isInteger(days) || days < 0 || days > 366)
    throw new ValidationError(["days must be a whole number from 0 to 366"]);
  const tones = opts?.tones ?? ["celebrate", "quiet"];
  const bad = tones.filter((t) => !OCCASION_TONES.includes(t));
  if (bad.length) throw new ValidationError([`unknown tone: ${bad.join(", ")}`]);
  return occasions(rt, subject, days, tones);
}

export async function explainMemoryEntry(rt: Runtime, id: string): Promise<Explanation> {
  const entry = await rt.store.get(id);
  if (!entry) throw new NotFoundError(`entry ${id}`);
  const [history, text, origin, signals] = await Promise.all([
    rt.store.history(id),
    explainEntry(rt, entry, await subjectTimezone(rt.ctx, entry.user)),
    originMessages(rt.ctx, entry.originMsgIds),
    rt.signals.fromEntry(id),
  ]);
  return { entry, history, signals, origin, text };
}

export async function storedSecret(ctx: StoreContext): Promise<string> {
  const key = `erasure_secret:${ctx.ns}`;
  await ctx.db.execute("INSERT INTO xavier_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", [
    key,
    randomHex(32),
  ]);
  const { rows } = await ctx.db.execute("SELECT value FROM xavier_meta WHERE key = ?", [key]);
  const row = rows[0];
  if (!row) throw new Error(`missing erasure secret for namespace ${ctx.ns}`);
  return String(row.value);
}

async function originMessages(ctx: StoreContext, ids: string[]): Promise<Message[]> {
  if (!ids.length) return [];
  const { rows } = await ctx.db.execute(
    "SELECT id, session_id, role, content, created_at FROM messages WHERE ns = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY seq",
    [ctx.ns, JSON.stringify(ids)],
  );
  return rows.map((r) => ({
    id: String(r.id),
    sessionId: String(r.session_id),
    role: String(r.role) as Message["role"],
    content: String(r.content),
    createdAt: String(r.created_at),
  }));
}

import { keywords, overlap } from "../agent/rules.js";
import type { Runtime } from "../core/runtime.js";
import type { CueType, Entry } from "../core/types.js";
import { newId } from "../core/util.js";
import { breakNotified, daysSince, habitCandidates, habitDue } from "../proactive/baseline.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import {
  ASIDE_IGNORED,
  ASIDE_TURNS,
  ASKED_SALIENCE,
  BUNDLE,
  DEFAULT_SALIENCE,
  INSIGHT_ASIDE_DAYS,
  isSensitive,
  NOTE_SALIENCE,
  normalize,
  noticed,
  parseCues,
  SESSION_TURNS,
  STARTING,
  scoreCues,
} from "./association-score.js";

export { noticed };

const OPEN_LOOP = `e.kind IN ('commitment', 'watch', 'goal', 'state') AND coalesce(e.loop_state, 'open') = 'open'`;
const NOTICED = `e.trigger = 'cue' AND e.kind IN ('attribute', 'insight')`;

interface AsideNote {
  id: string;
  content: string;
}

export interface Aside {
  entries: Entry[];
  /** A journal note, only when no open loop or habit matched. Not a fact. */
  note?: AsideNote;
  /** An unresolved question of the assistant's own (§3.9.2), only when nothing else matched. */
  thread?: AsideNote;
  /** Personal mode only: a habit that usually happens and has not (§3.8), with the gap. */
  break?: { entry: Entry; days: number };
  /** Several items for one activity or place: "while you're at it". */
  bundled: boolean;
}

interface Match {
  entry: Entry;
  types: Set<CueType>;
  cues: Set<string>;
  score: number;
}

/** The aside for this turn, if one passes the threshold and the inhibition rules. */
export async function associate(rt: Runtime, subject: string, message: string): Promise<Aside | undefined> {
  const { ctx } = rt;
  const text = normalize(message);
  if (!rt.opts.asides || !text || isSensitive(text)) return undefined;
  const now = ctx.now().toISOString();

  const insightSince = new Date(ctx.now().getTime() - INSIGHT_ASIDE_DAYS * 86_400_000).toISOString();
  const [{ rows: sessionRows }, { rows: lastRows }, { rows: insightRows }] = await Promise.all([
    ctx.db.execute(
      "SELECT session_id, tone, last_message_at FROM sessions WHERE ns = ? AND subject = ? ORDER BY last_message_at DESC NULLS LAST LIMIT 1",
      [ctx.ns, subject],
    ),
    ctx.db.execute(
      "SELECT message_seq FROM asides WHERE ns = ? AND subject = ? ORDER BY shown_at DESC, message_seq DESC LIMIT 1",
      [ctx.ns, subject],
    ),
    ctx.db.execute(
      `SELECT COUNT(*) AS n FROM asides a JOIN entries e ON e.ns = a.ns AND e.id = a.entry_id
        WHERE a.ns = ? AND a.subject = ? AND e.kind = 'insight' AND a.shown_at > ?`,
      [ctx.ns, subject, insightSince],
    ),
  ]);
  if (sessionRows[0]?.tone === "sensitive") return undefined;
  const sessionId = sessionRows[0] ? String(sessionRows[0].session_id) : null;
  const [{ rows: recentRows }, { rows: turnRows }, { rows }] = await Promise.all([
    sessionId
      ? ctx.db.execute(
          "SELECT content FROM messages WHERE ns = ? AND session_id = ? AND role = 'user' ORDER BY seq DESC LIMIT ?",
          [ctx.ns, sessionId, SESSION_TURNS],
        )
      : Promise.resolve({ rows: [] }),
    lastRows[0]
      ? ctx.db.execute(
          `SELECT COUNT(*) AS n, max(CASE WHEN m.content = ? THEN 1 ELSE 0 END) AS logged FROM sessions s CROSS JOIN messages m ON m.ns = s.ns AND m.session_id = s.session_id
            WHERE s.ns = ? AND s.subject = ? AND m.role = 'user' AND m.seq > ?`,
          [message, ctx.ns, subject, Number(lastRows[0].message_seq)],
        )
      : Promise.resolve({ rows: [] }),
    ctx.db.execute(
      `SELECT ${ENTRY_SELECT},
              (SELECT COUNT(*) FROM asides a WHERE a.ns = e.ns AND a.entry_id = e.id AND a.entry_version = e.version) AS shown,
              (SELECT COUNT(*) FROM asides a WHERE a.ns = e.ns AND a.entry_id = e.id AND a.session_id IS NOT DISTINCT FROM ?) AS shown_here
         FROM entries e
        WHERE e.ns = ? AND e.subject = ? AND e.status = 'active' AND e.cues_json IS NOT NULL
          AND (e.expires_at IS NULL OR e.expires_at > ?) AND ((${OPEN_LOOP}) OR (${NOTICED}))`,
      [sessionId, ctx.ns, subject, now],
    ),
  ]);
  const recent = recentRows.map((r) => normalize(String(r.content)));
  const before = recent[0] === text ? recent.slice(1) : recent;
  if (before.slice(0, 2).some(isSensitive)) return undefined;
  const quietMs = ctx.now().getTime() - Date.parse(String(sessionRows[0]?.last_message_at));
  const earlier = quietMs < rt.opts.sessions.idleMinutes * 60_000 ? before : [];
  if (lastRows[0]) {
    const turns = Number(turnRows[0]?.n ?? 0) + (Number(turnRows[0]?.logged ?? 0) ? 0 : 1);
    if (turns < ASIDE_TURNS) return undefined;
  }
  const insightShown = Number(insightRows[0]?.n ?? 0) > 0;

  const matches: Match[] = [];
  for (const row of rows) {
    const shown = Number(row.shown ?? 0);
    if (Number(row.shown_here ?? 0) > 0 || shown >= ASIDE_IGNORED) continue;
    const entry = rowToEntry(row);
    if (entry.kind === "insight" && insightShown) continue;
    const asked = entry.basis === "explicit" && entry.trigger === "cue";
    const salience = asked ? Math.max(entry.salience ?? 0, ASKED_SALIENCE) : (entry.salience ?? DEFAULT_SALIENCE);
    const scored = scoreCues(entry.cues, text, earlier, salience, shown);
    if (scored) matches.push({ entry, ...scored });
  }
  if (!matches.length) {
    const note = await matchingNote(ctx, subject, sessionId, text, earlier);
    if (note) return { entries: [], note, bundled: false };
    const thread = await matchingThread(ctx, subject);
    if (thread) return { entries: [], thread, bundled: false };
    return matchingBreak(rt, subject, sessionId, text);
  }
  matches.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));

  const [top] = matches;
  if (!top) return undefined;
  const activities = new Set(top.entry.cues?.activities ?? []);
  const places = new Set(top.entry.cues?.places ?? []);
  const context = [...top.cues].filter((c) => activities.has(c) || places.has(c));
  if (context.length && STARTING.test(text) && !noticed(top.entry)) {
    const together = matches.filter((m) => !noticed(m.entry) && context.some((c) => m.cues.has(c))).slice(0, BUNDLE);
    if (together.length > 1) return { entries: together.map((m) => m.entry), bundled: true };
  }
  return { entries: [top.entry], bundled: false };
}

/** A journal note or thread row shown as an aside: one row in `asides`, once ever per row. */
export async function recordAside(rt: Runtime, subject: string, aside: Aside): Promise<void> {
  const { ctx } = rt;
  const at = ctx.now();
  const latest = `SELECT m.session_id, m.seq FROM sessions s CROSS JOIN messages m ON m.ns = s.ns AND m.session_id = s.session_id
                   WHERE s.ns = ? AND s.subject = ? ORDER BY m.seq DESC LIMIT 1`;
  const journal = aside.note ?? aside.thread;
  const shown = journal
    ? [{ id: journal.id, version: 1 }]
    : aside.break
      ? [{ id: aside.break.entry.id, version: aside.break.entry.version }]
      : aside.entries.map((e) => ({ id: e.id, version: e.version }));
  const stmts = shown.map((e) => ({
    sql: `INSERT INTO asides (id, ns, subject, session_id, entry_id, entry_version, message_seq, shown_at)
          SELECT ?, ?, ?, l.session_id, ?, CAST(? AS INTEGER), coalesce(l.seq, 0), ? FROM (SELECT 1) one LEFT JOIN (${latest}) l ON true`,
    params: [newId("as", at), ctx.ns, subject, e.id, e.version, at.toISOString(), ctx.ns, subject],
  }));
  if (aside.thread) {
    stmts.push({
      sql: "UPDATE journal SET offered_at = ? WHERE ns = ? AND id = ? AND offered_at IS NULL",
      params: [at.toISOString(), ctx.ns, aside.thread.id],
    });
  }
  await ctx.db.batch(stmts);
}

async function matchingNote(
  ctx: Runtime["ctx"],
  subject: string,
  sessionId: string | null,
  text: string,
  earlier: string[],
): Promise<AsideNote | undefined> {
  const { rows } = await ctx.db.execute(
    `SELECT j.id, j.content, j.cues_json,
            (SELECT COUNT(*) FROM asides a WHERE a.ns = j.ns AND a.entry_id = j.id) AS shown,
            (SELECT COUNT(*) FROM asides a WHERE a.ns = j.ns AND a.entry_id = j.id AND a.session_id IS NOT DISTINCT FROM ?) AS shown_here
       FROM journal j
      WHERE j.ns = ? AND j.subject = ? AND j.type = 'note' AND j.archived_at IS NULL AND j.cues_json IS NOT NULL
      ORDER BY j.created_at DESC LIMIT 50`,
    [sessionId, ctx.ns, subject],
  );
  let best: (AsideNote & { score: number }) | undefined;
  for (const row of rows) {
    const shown = Number(row.shown ?? 0);
    if (Number(row.shown_here ?? 0) > 0 || shown >= ASIDE_IGNORED) continue;
    const scored = scoreCues(parseCues(row.cues_json), text, earlier, NOTE_SALIENCE, shown);
    if (!scored) continue;
    const note = { id: String(row.id), content: String(row.content), score: scored.score };
    if (!best || note.score > best.score || (note.score === best.score && note.id < best.id)) best = note;
  }
  return best ? { id: best.id, content: best.content } : undefined;
}

async function matchingThread(ctx: Runtime["ctx"], subject: string): Promise<AsideNote | undefined> {
  const { rows } = await ctx.db.execute(
    `SELECT id, content FROM journal
      WHERE ns = ? AND subject = ? AND type = 'open_thread' AND holder = 'agent'
        AND archived_at IS NULL AND offered_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [ctx.ns, subject, ctx.now().toISOString()],
  );
  const r = rows[0];
  return r ? { id: String(r.id), content: String(r.content) } : undefined;
}

async function matchingBreak(
  rt: Runtime,
  subject: string,
  sessionId: string | null,
  text: string,
): Promise<Aside | undefined> {
  if (rt.opts.attention !== "personal") return undefined;
  const now = rt.ctx.now();
  const words = keywords(text);
  const due = (await habitCandidates(rt.ctx, subject, sessionId))
    .flatMap((c) => {
      if (c.shownHere !== 0 || c.shown >= ASIDE_IGNORED || !habitDue(c.entry, now) || !c.entry.lastSeenAt) return [];
      return [{ entry: c.entry, days: daysSince(c.entry.lastSeenAt, now) }];
    })
    .sort((a, b) => b.days - a.days || a.entry.id.localeCompare(b.entry.id));
  const eligible = due.filter(({ entry }) => overlap(words, keywords(entry.content)) < 2);
  const notified = await Promise.all(eligible.map(({ entry }) => breakNotified(rt.ctx, entry)));
  const match = eligible.find((_, i) => !notified[i]);
  return match ? { entries: [], break: match, bundled: false } : undefined;
}

import type { Runtime } from "../core/runtime.js";
import { localStamp, throughDay, ymd } from "../core/time.js";
import type { Entry } from "../core/types.js";
import { jsonList } from "../core/util.js";
import { escapeMemory, rank } from "../recall/instructions.js";
import { recall } from "../recall/recall.js";
import { currentChapter } from "../storage/chapters.js";
import { cueList } from "../storage/entries.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import { FORGOTTEN } from "../storage/forget.js";
import type { Range, RangeMessage, ShownEvent, ShownNote } from "./reviewer-schema.js";
import { DAY_MS, rowString } from "./shared.js";

const MAX_CONTEXT_ENTRIES = 80;
const MAX_USER_MESSAGE_CHARS = 4000;
const MAX_ASSISTANT_MESSAGE_CHARS = 1500;
const MAX_EVENT_DATA_CHARS = 400;
const MAX_NOTES = 20;
const MAX_EVENTS = 50;
const MAX_SHOWN_ASIDES = 10;
const MAX_RECALL_QUERY_CHARS = 2000;

export async function buildReviewInput(
  rt: Runtime,
  sessionId: string,
  subject: string,
  tz: string,
  range: Range,
): Promise<{ text: string; notes: ShownNote[]; events: ShownEvent[]; hasThreads: boolean }> {
  const { ctx } = rt;
  const now = ctx.now();
  const ids = range.messages.map((m) => m.id);
  const first = range.messages[0];
  const last = range.messages.at(-1);
  if (!first || !last) return { text: "", notes: [], events: [], hasThreads: false };

  const query = range.messages
    .filter((m) => m.role === "user" && m.content !== FORGOTTEN)
    .map((m) => m.content)
    .join("\n")
    .slice(-MAX_RECALL_QUERY_CHARS);
  const implicit = rt.opts.proactive === "implicit";
  const hasSignals = rt.signals.keys.length > 0;
  const emptyRows = { rows: [] as Record<string, unknown>[] };

  const [
    { rows: toneRows },
    { rows: leadRows },
    { rows: cardRows },
    found,
    { rows: notes },
    { rows: threads },
    { rows: events },
    chapter,
    asideRows,
    { rows: fb },
    { rows: sig },
  ] = await Promise.all([
    ctx.db.execute("SELECT tone FROM sessions WHERE ns = ? AND session_id = ?", [ctx.ns, sessionId]),
    ctx.db.execute(
      `SELECT ${ENTRY_SELECT} FROM entries e
        WHERE e.ns = ? AND e.subject = ? AND e.status = 'active' AND e.kind <> 'rapport'
          AND EXISTS (SELECT 1 FROM json_each(e.origin_msg_ids) o WHERE o.value IN (SELECT value FROM json_each(?)))
        ORDER BY e.seq`,
      [ctx.ns, subject, jsonList(ids)],
    ),
    ctx.db.execute(
      `SELECT ${ENTRY_SELECT} FROM entries e
        WHERE e.ns = ? AND e.status = 'active' AND (e.path = ? OR (e.path = 'MEMORY.md' AND e.subject = ?))
        ORDER BY e.seq`,
      [ctx.ns, `peers/${subject}.md`, subject],
    ),
    query.trim()
      ? recall(ctx, query, { user: subject, k: 30, budget: rt.opts.budgets.search * 2 })
      : Promise.resolve([]),
    ctx.db.execute(
      `SELECT id, content, created_at FROM journal
        WHERE ns = ? AND subject = ? AND type = 'note' AND archived_at IS NULL AND created_at > ? AND created_at <= ?
        ORDER BY created_at DESC LIMIT ?`,
      [
        ctx.ns,
        subject,
        range.since ?? new Date(now.getTime() - rt.opts.journalDays * DAY_MS).toISOString(),
        now.toISOString(),
        MAX_NOTES,
      ],
    ),
    ctx.db.execute(
      `SELECT id, content, created_at, holder FROM journal
        WHERE ns = ? AND subject = ? AND type = 'open_thread' AND archived_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
        ORDER BY created_at DESC LIMIT ?`,
      [ctx.ns, subject, now.toISOString(), MAX_NOTES],
    ),
    ctx.db.execute(
      "SELECT id, type, data_json, at FROM events WHERE ns = ? AND subject = ? AND at >= ? AND at <= ? ORDER BY at LIMIT ?",
      [ctx.ns, subject, first.createdAt, last.createdAt, MAX_EVENTS],
    ),
    currentChapter(ctx, subject),
    fetchShownAsides(rt, subject),
    implicit
      ? ctx.db.execute(
          "SELECT category, sent, opened, useful, dismissed, ignored FROM watch_feedback WHERE ns = ? AND subject = ? ORDER BY category LIMIT 30",
          [ctx.ns, subject],
        )
      : Promise.resolve(emptyRows),
    hasSignals
      ? ctx.db.execute(
          "SELECT key, value_json, status, source_entry_id, author, dirty FROM signals WHERE ns = ? AND subject = ? AND status IN ('provisional', 'active') ORDER BY key",
          [ctx.ns, subject],
        )
      : Promise.resolve(emptyRows),
  ]);

  const tone = toneRows[0]?.tone ? rowString(toneRows[0].tone) : undefined;
  const fromRange = leadRows.map(rowToEntry);
  const foundIds = found.filter((r) => r.source === "entry").map((r) => r.id);
  const { rows: foundRows } = foundIds.length
    ? await ctx.db.execute(
        `SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.id IN (SELECT value FROM json_each(?))`,
        [ctx.ns, jsonList(foundIds)],
      )
    : emptyRows;

  const shown = new Set(fromRange.map((e) => e.id));
  const context: Entry[] = [];
  for (const e of [...foundRows.map(rowToEntry), ...rank(cardRows.map(rowToEntry))]) {
    if (shown.has(e.id) || e.user !== subject || context.length >= MAX_CONTEXT_ENTRIES) continue;
    shown.add(e.id);
    context.push(e);
  }

  const out = [
    `Subject: ${escapeMemory(subject)}. Timezone: ${tz}. Now: ${localStamp(now, tz)}. Write entries in ${rt.opts.language}.${tone ? ` Session tone: ${tone}.` : ""}`,
    chapter
      ? `Chapter: [${chapter.id}] ${escapeMemory(chapter.label)}, since ${localStamp(new Date(chapter.startedAt), tz)}.`
      : "Chapter: none.",
    "",
    `<transcript messages="m1-m${range.messages.length}">`,
    ...range.messages.map((m) => `[${m.ref}] ${m.role}, ${localStamp(m.createdAt, tz)}: ${messageText(m)}`),
    "</transcript>",
    "",
    "<saved_from_these_messages>",
    ...(fromRange.length ? fromRange.map((e) => entryLine(e, tz)) : ["(nothing)"]),
    "</saved_from_these_messages>",
    "",
    "<current_memory>",
    ...(context.length ? context.map((e) => entryLine(e, tz)) : ["(nothing stored yet)"]),
    "</current_memory>",
  ];
  const seen = asideRows.map((r) => {
    const e = rowToEntry(r);
    const stamp = localStamp(String(r.last_shown), tz);
    return shown.has(e.id) ? `- [${e.id}] (shown ${stamp})` : `${entryLine(e, tz)} (shown ${stamp})`;
  });
  if (seen.length) {
    out.push("", "<shown_asides>", ...seen, "</shown_asides>");
  }
  const shownNotes: ShownNote[] = notes.map((n) => ({
    id: String(n.id),
    content: String(n.content),
    createdAt: String(n.created_at),
  }));
  if (shownNotes.length) {
    out.push(
      "",
      "<notes>",
      ...shownNotes.reverse().map((n) => `- [${n.id}] ${localStamp(n.createdAt, tz)}: ${escapeMemory(n.content)}`),
      "</notes>",
    );
  }
  if (threads.length) {
    out.push(
      "",
      "<open_threads>",
      ...threads
        .reverse()
        .map(
          (t) =>
            `[${String(t.id)}] ${localStamp(String(t.created_at), tz)}${rowString(t.holder ?? "user") === "agent" ? " (your unresolved question)" : ""}: ${escapeMemory(String(t.content))}`,
        ),
      "</open_threads>",
    );
  }
  if (implicit) {
    out.push("", "Implicit watches (add_watch): on.");
    if (fb.length) {
      out.push(
        "<watch_categories>",
        ...fb.map(
          (f) =>
            `- ${escapeMemory(String(f.category))}: ${rowString(f.sent)} sent, ${rowString(f.opened)} opened, ${rowString(f.useful)} useful, ${rowString(f.dismissed)} not wanted, ${rowString(f.ignored)} ignored`,
        ),
        "</watch_categories>",
      );
    }
  }
  if (hasSignals) {
    out.push(
      "",
      "<signals>",
      ...(sig.length
        ? sig.map(
            (g) =>
              `- ${String(g.key)} = ${escapeMemory(String(g.value_json))} (${String(g.status)}, from ${String(g.source_entry_id)}, by ${String(g.author)}${Number(g.dirty) ? "; its entry was edited, check it" : ""})`,
          )
        : ["(none set)"]),
      "</signals>",
    );
  }
  const shownEvents: ShownEvent[] = events.map((e) => {
    const raw = rowString(e.data_json ?? "");
    return {
      id: String(e.id),
      type: String(e.type),
      at: String(e.at),
      data: raw,
      witnesses: witnessesOf(raw),
    };
  });
  if (shownEvents.length) {
    out.push(
      "",
      "<app_events>",
      ...shownEvents.map(
        (e) =>
          `- [${escapeMemory(e.id)}] ${localStamp(e.at, tz)} ${escapeMemory(e.type)} ${escapeMemory(capText(e.data, MAX_EVENT_DATA_CHARS))}`,
      ),
      "</app_events>",
    );
  }
  return { text: out.join("\n"), notes: shownNotes, events: shownEvents, hasThreads: threads.length > 0 };
}

/** `[id v2 by lead] kind, details: content`, everything the reviewer needs to name it in an op. */
export function entryLine(e: Entry, tz: string): string {
  const notes: string[] = [e.kind];
  if (e.kind === "instruction")
    notes.push(
      e.ruleConfirmed ? "confirmed rule" : e.replaces ? `candidate replacing ${e.replaces}` : "candidate rule",
    );
  if (e.basis === "inferred") notes.push(e.premiseIds.length ? `inferred from ${e.premiseIds.join(", ")}` : "inferred");
  if (e.path !== "MEMORY.md" && !e.path.startsWith("peers/")) notes.push(e.path);
  if (e.loopState) notes.push(e.loopState);
  if (e.ownerParty) notes.push(`owner ${e.ownerParty}`);
  if (e.dueAt) notes.push(`due ${throughDay(e.dueAt, tz)}`);
  if (e.expiresAt) notes.push(`expires ${ymd(e.expiresAt, tz)}`);
  if (e.observedAt) notes.push(`said ${ymd(e.observedAt, tz)}`);
  if (e.outcomeOf) notes.push(`outcome of ${e.outcomeOf}`);
  if (e.valence) notes.push(e.valence);
  if (e.recursOn) notes.push(`every ${e.recursOn}, ${e.occasionTone ?? "quiet"}`);
  if (e.cues) notes.push(`cues ${cueList(e.cues).join("/")}`);
  if (e.salience != null) notes.push(`salience ${e.salience}`);
  if (e.mentions > 1) notes.push(`${e.mentions} mentions`);
  return `- [${e.id} v${e.version} by ${e.author}] ${notes.join(", ")}: ${escapeMemory(e.content)}`;
}

function witnessesOf(dataJson: string): string[] {
  if (!dataJson) return [];
  let data: unknown;
  try {
    data = JSON.parse(dataJson);
  } catch {
    return [dataJson];
  }
  if (typeof data === "string") return [data];
  if (!data || typeof data !== "object" || Array.isArray(data)) return [dataJson];
  const obj = data as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["text", "quote", "data"] as const) {
    if (typeof obj[key] === "string" && obj[key].trim()) out.push(obj[key]);
  }
  return out.length ? out : [dataJson];
}

function capText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function messageText(m: RangeMessage): string {
  if (m.content === FORGOTTEN) return FORGOTTEN;
  const max = m.role === "assistant" ? MAX_ASSISTANT_MESSAGE_CHARS : MAX_USER_MESSAGE_CHARS;
  return escapeMemory(capText(m.content, max));
}

async function fetchShownAsides(rt: Runtime, subject: string): Promise<Record<string, unknown>[]> {
  const { rows } = await rt.ctx.db.execute(
    `SELECT ${ENTRY_SELECT}, a.last_shown
       FROM (SELECT ns, entry_id, max(shown_at) AS last_shown FROM asides WHERE ns = ? AND subject = ? GROUP BY ns, entry_id) a
       JOIN entries e ON e.ns = a.ns AND e.id = a.entry_id
      WHERE e.status = 'active'
        AND e.kind IN ('commitment', 'watch', 'goal', 'state') AND coalesce(e.loop_state, 'open') = 'open'
        AND (e.expires_at IS NULL OR e.expires_at > ?)
      ORDER BY a.last_shown DESC LIMIT ?`,
    [rt.ctx.ns, subject, rt.ctx.now().toISOString(), MAX_SHOWN_ASIDES],
  );
  return rows;
}

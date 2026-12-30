import { keywords, overlap } from "../agent/rules.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import { ValidationError } from "../core/errors.js";
import { escapeMemory } from "../recall/instructions.js";
import type { Runtime } from "../core/runtime.js";
import { confidenceValue, type Signal } from "./signals.js";
import type { Actor, Entry, Kind } from "../core/types.js";
import { newId } from "../core/util.js";

const BACKFILL_ENTRIES = 80;
const BACKFILL_FILTER_THRESHOLD = 25;
const BACKFILL_MAX_ENTRIES = 30;
const BACKFILL_MAX_TOKENS = 512;
const STATIC_KINDS = new Set<Kind>(["identity", "attribute", "relationship", "preference", "instruction"]);

/**
 * Sets a value by hand. The source is the entry given, or the one behind the current value.
 * A user's change also leaves a journal note, so the next review brings the narrative in
 * line with it (I2: the signal does not rewrite the entry itself).
 */
export async function setSignal(
  rt: Runtime,
  subject: string,
  key: string,
  value: unknown,
  opts: { actor?: Actor; sourceEntryId?: string } = {},
): Promise<Signal> {
  const actor = opts.actor ?? { author: "user" };
  const checked = await rt.signals.check(key, value);
  if ("issue" in checked) throw new ValidationError([checked.issue]);
  const current = await rt.signals.current(subject, key);
  const source = opts.sourceEntryId ?? current?.sourceEntryId;
  if (!source) {
    throw new ValidationError([`${key} has no value yet, so it needs sourceEntryId: the entry that justifies it (I2)`]);
  }
  await rt.signals.sourceFor(subject, source);
  const { stmts, signal } = rt.signals.write(
    {
      user: subject,
      key,
      value: checked.value,
      sourceEntryId: source,
      actor,
      status: "active",
      kind: "explicit",
      confidence: 1,
    },
    current,
  );
  const changed = !current || JSON.stringify(current.value) !== JSON.stringify(checked.value);
  if (changed && actor.author === "user") {
    const was = current ? ` (was ${JSON.stringify(current.value)})` : "";
    stmts.push({
      sql: "INSERT INTO journal (id, ns, subject, type, content, author, agent_id, created_at) VALUES (?, ?, ?, 'note', ?, 'user', ?, ?)",
      params: [
        newId("j", rt.ctx.now()),
        rt.ctx.ns,
        subject,
        `User set ${key} to ${JSON.stringify(checked.value)}${was}; entry ${source} may need to match.`,
        actor.agentId ?? null,
        rt.ctx.now().toISOString(),
      ],
    });
  }
  if (stmts.length) await rt.signals.commit(stmts, [{ user: subject, key }]);
  const saved = signal ?? (await rt.signals.current(subject, key));
  if (!saved) throw new Error(`signal ${key} missing after set`);
  return saved;
}

export interface BackfillResult {
  /** Subjects looked at in this call. */
  subjects: number;
  /** Values written. */
  written: number;
  /** No subjects are left for this key; later calls start over. */
  done: boolean;
}

const BACKFILL_SCHEMA = {
  type: "object",
  properties: {
    value: { description: "The value, or null when the entries do not say." },
    entry: { type: ["string", "null"], description: "The id of the entry that justifies it." },
    kind: { type: "string", enum: ["explicit", "inferred"] },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
  },
  required: ["value", "entry"],
} as const;

/**
 * Derives `key` for up to `limit` subjects that have active entries and no current value,
 * one bounded model call each. A cursor in `xavier_meta` lets the next call go on where
 * this one stopped; a limit that postpones a call stops the run without moving past it.
 */
export async function backfillSignal(rt: Runtime, key: string, opts: { limit?: number } = {}): Promise<BackfillResult> {
  if (!rt.signals.keys.includes(key)) throw new ValidationError([`${key} is not a declared signal`]);
  const role = rt.opts.models.gardener ? "gardener" : "reviewer";
  if (!rt.opts.models[role]) throw new ValidationError(["backfill needs models.gardener or models.reviewer"]);
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 1000));
  const cursorKey = `backfill:${rt.ctx.ns}:${key}`;
  const { db, ns } = rt.ctx;

  const { rows: c } = await db.execute("SELECT value FROM xavier_meta WHERE key = ?", [cursorKey]);
  const after = c[0] ? String(c[0].value) : "";
  const { rows } = await db.execute(
    `SELECT DISTINCT e.subject FROM entries e WHERE e.ns = ? AND e.status = 'active' AND e.subject IS NOT NULL AND e.subject > ?
       AND NOT EXISTS (SELECT 1 FROM signals s WHERE s.ns = e.ns AND s.subject = e.subject AND s.key = ? AND s.status IN ('provisional', 'active'))
     ORDER BY e.subject LIMIT ?`,
    [ns, after, key, limit + 1],
  );
  const subjects = rows.slice(0, limit).map((r) => String(r.subject));
  const about =
    rt.signals
      .describe()
      .split("\n")
      .find((l) => l.startsWith(`- ${key}:`)) ?? key;
  const actor: Actor = { author: role === "gardener" ? "gardener" : "reviewer" };

  let looked = 0;
  let written = 0;
  for (const subject of subjects) {
    const { rows: er } = await db.execute(
      `SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.subject = ? AND e.status = 'active' ORDER BY e.updated_at DESC LIMIT ?`,
      [ns, subject, BACKFILL_ENTRIES],
    );
    const entries = selectBackfillEntries(er.map(rowToEntry), key, about);
    const result = await rt.callModel(
      role,
      {
        system: `You read what is known about one person and fill in one value an app tracks.
${about}
Answer only from the entries. When none states it or clearly implies it, value is null. "entry" is the id of the entry that justifies the value; kind is explicit when the entry says it outright.`,
        messages: [
          {
            role: "user",
            content: `<entries>\n${entries.map((e) => `[${e.id}] ${escapeMemory(e.content)}`).join("\n")}\n</entries>`,
          },
        ],
        schema: BACKFILL_SCHEMA,
        maxTokens: BACKFILL_MAX_TOKENS,
      },
      subject,
    );
    if (!result) break;
    looked++;
    try {
      const out = (result.output ?? {}) as { value?: unknown; entry?: unknown; kind?: unknown; confidence?: unknown };
      if (
        out.value !== null &&
        out.value !== undefined &&
        typeof out.entry === "string" &&
        entries.some((e) => e.id === out.entry)
      ) {
        const checked = await rt.signals.check(key, out.value);
        if ("issue" in checked) rt.emit({ type: "rejected", role, user: subject, issues: [checked.issue] });
        else {
          const current = await rt.signals.current(subject, key);
          if (!current) {
            const confidence = confidenceValue(out.confidence);
            const { stmts } = rt.signals.write(
              {
                user: subject,
                key,
                value: checked.value,
                sourceEntryId: out.entry,
                actor,
                status: "active",
                kind: out.kind === "inferred" ? "inferred" : "explicit",
                confidence,
              },
              null,
            );
            await rt.signals.commit(stmts, [{ user: subject, key }]);
            written++;
          }
        }
      }
    } catch (err) {
      const issue = err instanceof Error ? err.message : String(err);
      rt.emit({ type: "rejected", role, user: subject, issues: [issue] });
    }
    await db.execute(
      "INSERT INTO xavier_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [cursorKey, subject],
    );
  }
  const done = looked === subjects.length && rows.length <= limit;
  if (done) await db.execute("DELETE FROM xavier_meta WHERE key = ?", [cursorKey]);
  return { subjects: looked, written, done };
}

function selectBackfillEntries(entries: Entry[], key: string, about: string): Entry[] {
  if (entries.length <= BACKFILL_FILTER_THRESHOLD) return entries;
  const terms = keywords(`${key} ${about}`);
  const ranked = entries.map((entry, index) => ({
    entry,
    index,
    hits: overlap(terms, keywords(entry.content)),
    isStatic: STATIC_KINDS.has(entry.kind) ? 1 : 0,
  }));
  ranked.sort((a, b) => b.hits - a.hits || b.isStatic - a.isStatic || a.index - b.index);
  return ranked.slice(0, BACKFILL_MAX_ENTRIES).map((r) => r.entry);
}

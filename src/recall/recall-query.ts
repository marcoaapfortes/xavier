import { parseTimeRange, validTimezone } from "../core/time.js";
import type { Entry, RecallResult } from "../core/types.js";
import { jsonList, parseJsonArray } from "../core/util.js";
import { STOP_WORDS } from "../proactive/gate.js";
import type { StoreContext } from "../storage/entries.js";
import { fold, terms, WORD, type Candidate, type Understood } from "./recall-score.js";

const SLUG_FILLER = new Set(["the", "and", "for", "with", "her", "his", "their", "new", "old", "own"]);

export async function subjectTimezone(ctx: StoreContext, subject: string | null): Promise<string> {
  if (!subject) return validTimezone(ctx.timezone);
  const { rows } = await ctx.db.execute("SELECT timezone FROM subjects WHERE ns = ? AND subject = ?", [
    ctx.ns,
    subject,
  ]);
  const tz = rows[0]?.timezone;
  return validTimezone(typeof tz === "string" ? tz : ctx.timezone);
}

export async function subjectTimezones(
  ctx: StoreContext,
  subjects: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(subjects.filter((s): s is string => typeof s === "string" && s.length > 0))];
  if (!unique.length) return new Map();
  const { rows } = await ctx.db.execute(
    "SELECT subject, timezone FROM subjects WHERE ns = ? AND subject IN (SELECT value FROM json_each(?))",
    [ctx.ns, jsonList(unique)],
  );
  return new Map(
    rows.map((r) => [String(r.subject), validTimezone(typeof r.timezone === "string" ? r.timezone : ctx.timezone)]),
  );
}

export async function understand(
  ctx: StoreContext,
  query: string,
  subject: string | null,
  now: Date,
): Promise<Understood> {
  const words = terms(query);
  const foldedWords = words.map(fold);
  const grams = new Set<string>();
  for (const list of [words, foldedWords]) {
    for (let n = 1; n <= 3; n++) {
      for (let i = 0; i + n <= list.length; i++) grams.add(list.slice(i, i + n).join(" "));
    }
  }
  const haystack = ` ${foldedWords.join(" ")} `;
  const names = new Set(grams);
  const paths = new Set(foldedWords.map((w) => `people/${w}.md`));
  const mentioned = new Set<string>();

  const [tz, { rows }, { rows: pages }] = await Promise.all([
    subjectTimezone(ctx, subject),
    subject !== null
      ? ctx.db.execute(
          `SELECT name, aliases, path FROM entities WHERE ns = ? AND subject = ?
           UNION ALL
           SELECT name, aliases, path FROM entities WHERE ns = ? AND subject IS NULL
           LIMIT 1000`,
          [ctx.ns, subject, ctx.ns],
        )
      : ctx.db.execute("SELECT name, aliases, path FROM entities WHERE ns = ? AND subject IS NULL LIMIT 1000", [
          ctx.ns,
        ]),
    subject !== null
      ? ctx.db.execute(
          `SELECT path FROM entries WHERE ns = ? AND subject = ? AND status = 'active' AND (path LIKE 'people/%' OR path LIKE 'topics/%')
           UNION
           SELECT path FROM entries WHERE ns = ? AND subject IS NULL AND status = 'active' AND (path LIKE 'people/%' OR path LIKE 'topics/%')
           LIMIT 1000`,
          [ctx.ns, subject, ctx.ns],
        )
      : ctx.db.execute(
          `SELECT DISTINCT path FROM entries WHERE ns = ? AND subject IS NULL AND status = 'active'
              AND (path LIKE 'people/%' OR path LIKE 'topics/%') LIMIT 1000`,
          [ctx.ns],
        ),
  ]);
  const range = parseTimeRange(query, now, tz);

  for (const row of rows) {
    const name = String(row.name);
    const aliases = parseJsonArray(row.aliases).map(String);
    const hit = [name, ...aliases].some((n) => {
      const f = (fold(n).match(WORD) ?? []).join(" ");
      return f.length > 0 && haystack.includes(` ${f} `);
    });
    if (!hit) continue;
    mentioned.add(name);
    names.add(name.toLowerCase());
    names.add(fold(name));
    if (typeof row.path === "string" && row.path) paths.add(row.path);
  }

  for (const row of pages) {
    const path = String(row.path);
    const slug = path.slice(path.indexOf("/") + 1, -".md".length);
    const parts = slug.split("-").filter((p) => p.length >= 3 && !SLUG_FILLER.has(p));
    if (![slug.replace(/-/g, " "), ...parts].some((p) => haystack.includes(` ${fold(p)} `))) continue;
    paths.add(path);
  }
  const content = words.filter((w) => !STOP_WORDS.has(w));
  return {
    terms: words,
    words: content.length ? content : words,
    names: [...names],
    paths: [...paths],
    mentioned,
    range,
    tz,
  };
}

export async function chapterByName(
  ctx: StoreContext,
  subject: string | null,
  label: string,
): Promise<string | undefined> {
  if (!subject) return undefined;
  const { rows } = await ctx.db.execute(
    "SELECT id FROM chapters WHERE ns = ? AND subject = ? AND lower(label) = lower(?) ORDER BY started_at DESC LIMIT 1",
    [ctx.ns, subject, label.trim()],
  );
  return rows[0] ? String(rows[0].id) : undefined;
}

export async function chaptersOf(ctx: StoreContext, pool: Candidate[]): Promise<Map<string, string>> {
  const of = new Map<string, string>();
  const read = async (table: string, ids: string[]) => {
    if (!ids.length) return;
    const { rows } = await ctx.db.execute(
      `SELECT id, chapter_id FROM ${table} WHERE ns = ? AND id IN (SELECT value FROM json_each(?))`,
      [ctx.ns, jsonList(ids)],
    );
    for (const r of rows) if (typeof r.chapter_id === "string") of.set(String(r.id), r.chapter_id);
  };
  await Promise.all([
    read(
      "entries",
      pool.filter((c) => c.source === "entry").map((c) => c.key),
    ),
    read(
      "journal",
      pool.filter((c) => c.source === "journal").map((c) => c.key),
    ),
  ]);
  return of;
}

export async function pairOutcomes(
  ctx: StoreContext,
  entries: (Entry | null | undefined)[],
  results: RecallResult[],
): Promise<void> {
  const ids = entries.flatMap((e) => (e ? [e.id] : []));
  const targets = entries.flatMap((e) => (e?.outcomeOf ? [e.outcomeOf] : []));
  if (!ids.length) return;
  const outcomeCols = "id, content, outcome_of, valence, coalesce(observed_at, created_at) AS observed_at";
  const { rows } = targets.length
    ? await ctx.db.execute(
        `SELECT ${outcomeCols} FROM entries
          WHERE ns = ? AND status = 'active' AND outcome_of IN (SELECT value FROM json_each(?))
         UNION ALL
         SELECT ${outcomeCols} FROM entries
          WHERE ns = ? AND status IN ('active', 'superseded') AND id IN (SELECT value FROM json_each(?))
         ORDER BY 5 DESC`,
        [ctx.ns, jsonList(ids), ctx.ns, jsonList(targets)],
      )
    : await ctx.db.execute(
        `SELECT ${outcomeCols} FROM entries
          WHERE ns = ? AND status = 'active' AND outcome_of IN (SELECT value FROM json_each(?))
         ORDER BY 5 DESC`,
        [ctx.ns, jsonList(ids)],
      );
  entries.forEach((e, i) => {
    const r = results[i];
    if (!e || !r) return;
    const notes: string[] = [];
    const outcome = rows.find((row) => row.outcome_of === e.id);
    if (outcome)
      notes.push(
        `outcome (${String(outcome.valence)}, ${String(outcome.observed_at).slice(0, 10)}): ${String(outcome.content)}`,
      );
    const decision = e.outcomeOf ? rows.find((row) => row.id === e.outcomeOf) : undefined;
    if (decision) notes.push(`outcome of: ${String(decision.content)} (${String(decision.observed_at).slice(0, 10)})`);
    if (notes.length) r.context = [r.context, ...notes].filter(Boolean).join("; ");
  });
}

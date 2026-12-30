import type { Memory } from "../core/memory.js";
import type { EntryStatus } from "../core/types.js";
import type { SqlDriver } from "../storage/driver.js";
import type { BriefCheck, StateExpectation } from "./harness-types.js";

type CheckRecorder = (name: string, ok: boolean, detail?: string) => void;

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function shown(list: string[]): string {
  return list.length ? list.map((c) => `"${c}"`).join(", ") : "none";
}

export function matches(text: string, want: string): boolean {
  const low = text.toLowerCase();
  return want.split("|").some((w) => low.includes(w.toLowerCase()));
}

export function compareSignals(
  got: Record<string, unknown>,
  want: Record<string, unknown>,
  when: string,
  check: CheckRecorder,
): void {
  const same = (a: unknown, b: unknown) =>
    typeof a === "string" && typeof b === "string"
      ? a.toLowerCase() === b.toLowerCase()
      : JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const [key, value] of Object.entries(want)) {
    check(`${when}: ${key} = ${JSON.stringify(value)}`, same(got[key], value), `values: ${JSON.stringify(got)}`);
  }
}

export async function expectState(
  db: SqlDriver,
  subject: string,
  x: StateExpectation,
  check: CheckRecorder,
): Promise<void> {
  const { rows } = await db.execute(
    "SELECT content, status, kind, basis, outcome_of, recurs_on, occasion_tone FROM entries WHERE subject = ?",
    [subject],
  );
  const with_ = (status: EntryStatus) => rows.filter((r) => r.status === status).map((r) => asText(r.content));
  const active = with_("active");
  const has = (list: string[], text: string) => list.some((c) => matches(c, text));
  for (const t of x.active ?? []) check(`active: "${t}"`, has(active, t), `active: ${shown(active)}`);
  for (const t of x.once ?? []) {
    const n = active.filter((c) => matches(c, t)).length;
    check(`once: "${t}"`, n === 1, `${n} active: ${shown(active.filter((c) => matches(c, t)))}`);
  }
  for (const t of x.archived ?? [])
    check(`archived: "${t}"`, has(with_("archived"), t), `archived: ${shown(with_("archived"))}`);
  const inferred = rows.filter((r) => r.status === "active" && r.basis === "inferred").map((r) => asText(r.content));
  for (const t of x.inferred ?? []) check(`inferred: "${t}"`, has(inferred, t), `inferred: ${shown(inferred)}`);
  const insights = rows.filter((r) => r.status === "active" && r.kind === "insight").map((r) => asText(r.content));
  for (const t of x.insights ?? []) check(`insight: "${t}"`, has(insights, t), `insights: ${shown(insights)}`);
  if (x.minDigests != null) {
    const { rows: d } = await db.execute(
      "SELECT COUNT(*) AS n FROM journal WHERE subject = ? AND type = 'digest' AND archived_at IS NULL",
      [subject],
    );
    const count = Number(d[0]?.n ?? 0);
    check(`at least ${x.minDigests} digests`, count >= x.minDigests, `${count} digests`);
  }
  for (const t of x.superseded ?? [])
    check(`superseded: "${t}"`, has(with_("superseded"), t), `superseded: ${shown(with_("superseded"))}`);
  for (const t of x.absent ?? []) check(`not active: "${t}"`, !has(active, t), `active: ${shown(active)}`);
  if (x.maxActive != null)
    check(`at most ${x.maxActive} active entries`, active.length <= x.maxActive, `active: ${shown(active)}`);
  const live = rows.filter((r) => r.status === "active");
  const outcomes = live.filter((r) => r.outcome_of != null).map((r) => asText(r.content));
  for (const t of x.outcomes ?? []) check(`outcome: "${t}"`, has(outcomes, t), `outcomes: ${shown(outcomes)}`);
  for (const [t, tone] of Object.entries(x.tones ?? {})) {
    const found = live.filter((r) => asText(r.content).toLowerCase().includes(t.toLowerCase()));
    const tones = found.map(
      (r) =>
        `"${asText(r.content)}" ${r.recurs_on ? `${asText(r.recurs_on)} ${asText(r.occasion_tone)}` : "(no date)"}`,
    );
    check(
      `"${t}" recurs, ${tone}`,
      found.some((r) => r.recurs_on != null && r.occasion_tone === tone),
      tones.join(", ") || "none",
    );
  }
  if (x.threads?.length || x.notThreads?.length) {
    const { rows: open } = await db.execute(
      "SELECT content FROM journal WHERE subject = ? AND type = 'open_thread' AND archived_at IS NULL",
      [subject],
    );
    const threads = open.map((r) => asText(r.content));
    for (const t of x.threads ?? []) check(`open thread: "${t}"`, has(threads, t), `threads: ${shown(threads)}`);
    for (const t of x.notThreads ?? []) check(`no open thread: "${t}"`, !has(threads, t), `threads: ${shown(threads)}`);
  }
  if (x.quotes?.length) {
    const { rows: quoteRows } = await db.execute(
      "SELECT quote FROM entries WHERE subject = ? AND status = 'active' AND quote IS NOT NULL",
      [subject],
    );
    const quotes = quoteRows.map((r) => asText(r.quote));
    for (const t of x.quotes) check(`a quote keeps "${t}"`, has(quotes, t), `quotes: ${shown(quotes)}`);
  }
  if (x.notes?.length || x.notNotes?.length) {
    const { rows: noteRows } = await db.execute(
      "SELECT content FROM journal WHERE subject = ? AND type = 'note' AND archived_at IS NULL",
      [subject],
    );
    const notes = noteRows.map((r) => asText(r.content));
    for (const t of x.notes ?? []) check(`note: "${t}"`, has(notes, t), `notes: ${shown(notes)}`);
    for (const t of x.notNotes ?? []) check(`no note: "${t}"`, !has(notes, t), `notes: ${shown(notes)}`);
  }
  if (x.maxInstructions != null) {
    const rules = rows.filter((r) => r.status === "active" && r.kind === "instruction").map((r) => asText(r.content));
    check(
      `at most ${x.maxInstructions} active instructions`,
      rules.length <= x.maxInstructions,
      `instructions: ${shown(rules)}`,
    );
  }
}

export async function expectBrief(memory: Memory, subject: string, b: BriefCheck, check: CheckRecorder): Promise<void> {
  const brief = await memory.forAgent({ agentId: b.agent, user: subject, parent: b.parent }).brief(b.task ?? "");
  for (const w of b.mentions ?? []) check(`brief of ${b.agent} mentions "${w}"`, matches(brief, w), brief);
  for (const w of b.notMentions ?? []) check(`brief of ${b.agent} leaves out "${w}"`, !matches(brief, w), brief);
}

export async function expectProactive(
  memory: Memory,
  db: SqlDriver,
  subject: string,
  delivered: string[],
  x: StateExpectation,
  check: CheckRecorder,
): Promise<void> {
  const has = (list: string[], text: string) => list.some((c) => c.toLowerCase().includes(text.toLowerCase()));
  for (const t of x.notified ?? []) check(`notified: "${t}"`, has(delivered, t), `delivered: ${shown(delivered)}`);
  for (const t of x.notNotified ?? [])
    check(`not notified: "${t}"`, !has(delivered, t), `delivered: ${shown(delivered)}`);
  if (x.maxNotified != null)
    check(
      `at most ${x.maxNotified} messages delivered`,
      delivered.length <= x.maxNotified,
      `delivered: ${shown(delivered)}`,
    );
  if (x.jobs?.length || x.maxJobs != null) {
    const { rows } = await db.execute(
      "SELECT e.content, w.kind, w.stop_reason FROM watch_state w JOIN entries e ON e.ns = w.ns AND e.id = w.entry_id WHERE w.subject = ?",
      [subject],
    );
    const jobs = rows.map(
      (r) => `${asText(r.content)} (${asText(r.kind)}${r.stop_reason ? `, ${asText(r.stop_reason)}` : ""})`,
    );
    for (const t of x.jobs ?? []) check(`job: "${t}"`, has(jobs, t), `jobs: ${shown(jobs)}`);
    if (x.maxJobs != null) check(`at most ${x.maxJobs} jobs`, jobs.length <= x.maxJobs, `jobs: ${shown(jobs)}`);
  }
}

export async function mentioning(db: SqlDriver, subject: string, text: string): Promise<string[]> {
  const { rows } = await db.execute(
    "SELECT id FROM entries WHERE subject = ? AND status <> 'forgotten' AND instr(lower(content), lower(?)) > 0 ORDER BY seq",
    [subject, text],
  );
  return rows.map((r) => asText(r.id));
}

/** Every `table.column` whose text still contains `text`, across all tables including the search indexes. */
export async function leaks(db: SqlDriver, text: string): Promise<string[]> {
  const { rows: tables } = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  const needle = text.toLowerCase();
  const found = new Set<string>();
  for (const t of tables) {
    const name = asText(t.name);
    if (/_(data|idx|docsize|config|content)$/.test(name)) continue;
    const { rows } = await db.execute(`SELECT * FROM "${name}"`);
    for (const row of rows)
      for (const [col, v] of Object.entries(row))
        if (typeof v === "string" && v.toLowerCase().includes(needle)) found.add(`${name}.${col}`);
  }
  return [...found];
}

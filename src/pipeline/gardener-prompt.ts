import { STOP_WORDS } from "../agent/rules.js";
import type { Runtime } from "../core/runtime.js";
import { localStamp, ymd } from "../core/time.js";
import type { Entry } from "../core/types.js";
import { estimateTokens, jsonList } from "../core/util.js";
import { escapeMemory } from "../recall/instructions.js";
import { terms } from "../recall/recall-score.js";
import { ENTRY_SELECT, rowToEntry } from "../storage/entry-row.js";
import { fullTextMatch } from "../storage/fulltext.js";
import { INSIGHT_DAYS, RARELY_USED_DAYS, type GardenInput, type JournalRow } from "./gardener-schema.js";
import { entryLine } from "./reviewer-prompt.js";
import { DAY_MS } from "./shared.js";

const NEIGHBOURS = 5;
const MAX_NEIGHBOURS = 40;
const MAX_JOURNAL = 60;
const MAX_RARE = 10;
const MAX_CORE = 40;
const WORD = /[\p{L}\p{N}]+/gu;
const PT_STOP_WORDS = new Set(
  `de da do das dos em no na nos nas um uma uns umas o a os as e ou que com por para pra como mais mas foi ser tem são sao
  está esta estão estao seu sua seus suas ele ela eles elas isso isto aqui ali não nao sim já ja muito também tambem pelo pela
  aos ao à às eu você voce meu minha meus minhas ter tinha vai vou era`.split(/\s+/),
);

function neighbourTerms(text: string): string[] {
  const words = (text.normalize("NFKC").toLowerCase().match(WORD) ?? []).filter(
    (w) => w.length >= 2 && !STOP_WORDS.has(w) && !PT_STOP_WORDS.has(w),
  );
  return terms(words.join(" "));
}

export async function buildGardenInput(
  rt: Runtime,
  subject: string | null,
  tz: string,
  batch: number,
): Promise<GardenInput> {
  const { db, ns } = rt.ctx;
  const now = rt.ctx.now();
  const iso = now.toISOString();
  const old = new Date(now.getTime() - RARELY_USED_DAYS * DAY_MS).toISOString();
  const cutoff = new Date(now.getTime() - rt.opts.journalDays * DAY_MS).toISOString();
  const emptyRows = { rows: [] as Record<string, unknown>[] };
  const select = (where: string, params: unknown[], limit: number) =>
    db.execute(
      `SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.subject IS NOT DISTINCT FROM ? AND e.status = 'active' AND ${where} LIMIT ?`,
      [ns, subject, ...params, limit],
    );

  const [{ rows: ex }, { rows: ch }, { rows: rr }, { rows: cr }, { rows: jr }, { rows: sr }, { rows: ir }] =
    await Promise.all([
      select(
        "e.kind = 'state' AND e.author <> 'user' AND e.expires_at IS NOT NULL AND e.expires_at < ? ORDER BY e.expires_at",
        [iso],
        batch,
      ),
      select("e.dirty = 1 ORDER BY e.updated_at, e.seq", [], batch),
      select(
        `e.kind IN ('attribute', 'preference', 'state', 'episode', 'goal') AND e.author <> 'user' AND e.created_at < ?
         AND (e.last_recalled_at IS NULL OR e.last_recalled_at < ?) ORDER BY coalesce(e.last_recalled_at, e.created_at)`,
        [old, old],
        MAX_RARE * 2,
      ),
      select("e.path = 'MEMORY.md' ORDER BY e.created_at", [], 500),
      db.execute(
        `SELECT id, type, content, created_at FROM journal WHERE ns = ? AND subject IS NOT DISTINCT FROM ? AND archived_at IS NULL
         AND type IN ('note', 'session_summary') AND created_at < ? ORDER BY created_at, seq LIMIT ?`,
        [ns, subject, cutoff, MAX_JOURNAL],
      ),
      subject == null
        ? Promise.resolve(emptyRows)
        : db.execute(
            "SELECT id, key, value_json, status, source_entry_id, author, version, dirty FROM signals WHERE ns = ? AND subject = ? AND status IN ('provisional', 'active') ORDER BY key",
            [ns, subject],
          ),
      subject == null
        ? Promise.resolve({ rows: [{ n: 1 }] })
        : db.execute(
            "SELECT COUNT(*) AS n FROM entries WHERE ns = ? AND subject = ? AND kind = 'insight' AND author = 'gardener' AND created_at > ?",
            [ns, subject, new Date(now.getTime() - INSIGHT_DAYS * DAY_MS).toISOString()],
          ),
    ]);

  const expired = ex.map(rowToEntry);
  const gone = new Set(expired.map((e) => e.id));
  const changed = ch.map(rowToEntry).filter((e) => !gone.has(e.id));
  const changedIds = new Set(changed.map((e) => e.id));
  const shown = new Map(changed.map((e) => [e.id, e]));
  const premiseIds = [...new Set(changed.flatMap((e) => (e.basis === "inferred" ? e.premiseIds : [])))];

  const [neighbourBatches, { rows: pr }] = await Promise.all([
    Promise.all(
      changed.flatMap((e) => {
        const words = neighbourTerms(e.content);
        if (!words.length) return [];
        const similar = fullTextMatch(db, "entries_fts", words);
        return [
          db
            .execute(
              `SELECT ${ENTRY_SELECT} FROM ${similar.from}
          WHERE ${similar.where} AND e.ns = ? AND e.subject IS NOT DISTINCT FROM ? AND e.status = 'active' AND e.id <> ? AND e.kind <> 'rapport'
          ORDER BY ${similar.order} LIMIT ?`,
              [...similar.params, ns, subject, e.id, NEIGHBOURS],
            )
            .then(({ rows }) => rows.map(rowToEntry)),
        ];
      }),
    ),
    premiseIds.length
      ? db.execute(
          "SELECT id, status, superseded_by FROM entries WHERE ns = ? AND id IN (SELECT value FROM json_each(?))",
          [ns, jsonList(premiseIds)],
        )
      : Promise.resolve(emptyRows),
  ]);

  const neighbours: Entry[] = [];
  let hasChangedOverlap = false;
  for (const batchRows of neighbourBatches) {
    for (const n of batchRows) {
      if (gone.has(n.id)) continue;
      if (shown.has(n.id)) {
        if (changedIds.has(n.id)) hasChangedOverlap = true;
        continue;
      }
      if (neighbours.length >= MAX_NEIGHBOURS) continue;
      shown.set(n.id, n);
      neighbours.push(n);
    }
  }

  const premise = new Map(
    pr.map((r) => [
      String(r.id),
      r.status === "superseded" ? `superseded by ${String(r.superseded_by)}` : String(r.status),
    ]),
  );
  const hasBrokenPremise = changed.some(
    (e) => e.basis === "inferred" && e.premiseIds.some((p) => premise.get(p) !== "active"),
  );

  const rare = rr
    .map(rowToEntry)
    .filter((e) => !shown.has(e.id) && !gone.has(e.id))
    .slice(0, MAX_RARE);
  for (const e of rare) shown.set(e.id, e);

  const core = cr.map(rowToEntry);
  const coreTokens = estimateTokens(core.map((e) => e.content).join("\n"));
  const overflow =
    coreTokens > rt.opts.budgets.memoryMd
      ? core.filter((e) => !shown.has(e.id) && !gone.has(e.id)).slice(0, MAX_CORE)
      : [];
  for (const e of overflow) shown.set(e.id, e);

  const journal: JournalRow[] = jr.map((r) => ({
    id: String(r.id),
    type: String(r.type),
    content: String(r.content),
    createdAt: String(r.created_at),
  }));
  const insightAllowed = Number(ir[0]?.n ?? 0) === 0;

  const line = (e: Entry) => {
    const used =
      e.recallCount && e.lastRecalledAt
        ? `recalled ${e.recallCount}×, last ${ymd(e.lastRecalledAt, tz)}`
        : `never recalled, saved ${ymd(e.createdAt, tz)}`;
    const premises =
      e.basis === "inferred" && e.premiseIds.some((p) => premise.has(p) && premise.get(p) !== "active")
        ? `\n  premises: ${e.premiseIds.map((p) => `${p} (${premise.get(p) ?? "gone"})`).join(", ")}`
        : "";
    return `${entryLine(e, tz)} {${used}}${premises}`;
  };
  const out = [
    `Subject: ${subject == null ? "(shared rows, no subject)" : escapeMemory(subject)}. Timezone: ${tz}. Now: ${localStamp(now, tz)}. Write entries in ${rt.opts.language}.`,
    "",
    "<changed>",
    ...(changed.length ? changed.map(line) : ["(none)"]),
    "</changed>",
    "",
    "<neighbours>",
    ...(neighbours.length ? neighbours.map(line) : ["(none)"]),
    "</neighbours>",
  ];
  if (rare.length) out.push("", `<rarely_used days="${RARELY_USED_DAYS}">`, ...rare.map(line), "</rarely_used>");
  out.push("", `MEMORY.md: about ${coreTokens} tokens of ${rt.opts.budgets.memoryMd}.`);
  if (overflow.length) out.push("<core_overflow>", ...overflow.map(line), "</core_overflow>");
  if (sr.length) {
    out.push(
      "",
      "<signals>",
      ...sr.map(
        (g) =>
          `- ${String(g.key)} = ${escapeMemory(String(g.value_json))} (${String(g.status)}, from ${String(g.source_entry_id)}, by ${String(g.author)})`,
      ),
      "</signals>",
    );
  }
  if (journal.length) {
    out.push(
      "",
      `<journal_to_compact older_than_days="${rt.opts.journalDays}">`,
      ...journal.map((j) => `[${j.id}] ${localStamp(j.createdAt, tz)} ${j.type}: ${escapeMemory(j.content)}`),
      "</journal_to_compact>",
    );
  }
  out.push("", `New insight allowed: ${subject != null && insightAllowed ? "yes, at most one" : "no"}.`);
  if (subject == null) out.push("These rows belong to no subject: do not add entries.");

  return {
    changed,
    neighbours,
    rare,
    overflow,
    shown,
    expired,
    journal,
    signals: sr.map((g) => ({ id: String(g.id), version: Number(g.version), dirty: Number(g.dirty) === 1 })),
    insightAllowed: subject != null && insightAllowed,
    hasChangedOverlap,
    hasBrokenPremise,
    text: out.join("\n"),
  };
}

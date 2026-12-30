import { createMemory } from "../core/memory.js";
import type { Embedder } from "../recall/embed.js";
import { RANKING } from "../recall/recall.js";
import type { SqlDriver } from "../storage/driver.js";
import type { Probe } from "./retrieval-probe.js";

export { PROFILE_PROBE, type Probe, type ProbeFact, type ProbeQuery } from "./retrieval-probe.js";

const ME = "peers/me.md";

export type Stage = keyof typeof RANKING.stages;

export interface RetrievalOptions {
  open(): { db: SqlDriver; close?(): void };
  embed?: Embedder;
  /** Results per query. Default 8. */
  k?: number;
}

export interface RetrievalScore {
  config: string;
  recall: number;
  mrr: number;
  byType: Record<string, { recall: number; n: number }>;
  /** Results returned, on average, for questions memory cannot answer. */
  noise: number;
  misses: { q: string; want: string; got: string[] }[];
}

/** Scores one probe with the given stages switched off (and on). */
export async function scoreRetrieval(
  probe: Probe,
  opts: RetrievalOptions,
  off: Stage[] = [],
  config = "default",
  on: Stage[] = [],
): Promise<RetrievalScore> {
  const saved = { ...RANKING.stages };
  const handle = opts.open();
  try {
    for (const s of off) RANKING.stages[s] = false;
    for (const s of on) RANKING.stages[s] = true;
    const memory = createMemory({
      db: handle.db,
      maintenance: "scheduled",
      ...(opts.embed ? { embed: opts.embed } : {}),
    });
    await memory.migrate();
    for (const f of probe.facts) {
      const kind = f.kind ?? "attribute";
      const expiresAt = kind === "state" ? new Date(Date.now() + 60 * 86_400_000).toISOString() : null;
      await memory.facts.add(
        { path: f.path ?? ME, user: "me", content: f.content, kind, expiresAt },
        { author: "user" },
      );
    }
    if (opts.embed) while ((await memory.tick({ reviews: 0, tidies: 0, tasks: 0, embeds: 1000 })).embedded > 0);

    const k = opts.k ?? 8;
    let hits = 0;
    let rr = 0;
    const byType: Record<string, { recall: number; n: number }> = {};
    const misses: RetrievalScore["misses"] = [];
    for (const query of probe.queries) {
      const results = await memory.recall(query.q, { user: "me", k, budget: 100_000 });
      const rank = results.findIndex((r) => r.content.includes(query.want));
      const t = (byType[query.type] ??= { recall: 0, n: 0 });
      t.n++;
      if (rank >= 0) {
        hits++;
        rr += 1 / (rank + 1);
        t.recall++;
      } else {
        misses.push({ q: query.q, want: query.want, got: results.slice(0, 3).map((r) => r.content) });
      }
    }
    for (const t of Object.values(byType)) t.recall /= t.n;
    let noise = 0;
    for (const q of probe.unanswerable ?? [])
      noise += (await memory.recall(q, { user: "me", k, budget: 100_000 })).length;
    const n = probe.queries.length;
    return {
      config,
      recall: hits / n,
      mrr: rr / n,
      byType,
      noise: noise / Math.max(1, probe.unanswerable?.length ?? 0),
      misses,
    };
  } finally {
    Object.assign(RANKING.stages, saved);
    handle.close?.();
  }
}

/**
 * The default pipeline, then each stage flipped in turn (on stages off, off stages on;
 * vectors only with an embedder), then vectors alone.
 */
export async function ablateRetrieval(probe: Probe, opts: RetrievalOptions): Promise<RetrievalScore[]> {
  const stages = (Object.keys(RANKING.stages) as Stage[]).filter((s) => s !== "vectors" || opts.embed);
  const out = [await scoreRetrieval(probe, opts)];
  for (const s of stages) {
    const on = RANKING.stages[s];
    out.push(await scoreRetrieval(probe, opts, on ? [s] : [], on ? `no ${s}` : `with ${s}`, on ? [] : [s]));
  }
  if (opts.embed)
    out.push(await scoreRetrieval(probe, opts, ["fullText", "trigram", "entities", "journal"], "vectors only"));
  return out;
}

export function retrievalReport(scores: RetrievalScore[]): string {
  const base = scores[0];
  if (!base) return "";
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const types = Object.keys(base.byType);
  const lines = [
    `config        recall@8      MRR     noise  ${types.map((t) => t.padEnd(11)).join("")}`,
    ...scores.map((s) => {
      const delta =
        s === base ? "" : ` (${s.recall >= base.recall ? "+" : ""}${((s.recall - base.recall) * 100).toFixed(1)})`;
      return `${s.config.padEnd(14)}${(pct(s.recall) + delta).padEnd(14)}${s.mrr.toFixed(3).padEnd(8)}${s.noise.toFixed(1).padEnd(7)}${types
        .map((t) => pct(s.byType[t]?.recall ?? 0).padEnd(11))
        .join("")}`;
    }),
    "",
    `Missed by the default pipeline (${base.misses.length}):`,
    ...base.misses.map(
      (m) => `  "${m.q}" → wanted "${m.want}", got ${m.got.length ? m.got.map((g) => `"${g}"`).join(", ") : "nothing"}`,
    ),
  ];
  return lines.join("\n");
}

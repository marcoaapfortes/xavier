import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { ablateRetrieval, PROFILE_PROBE, retrievalReport, scoreRetrieval } from "../../src/eval/index.js";
import { RANKING } from "../../src/recall/recall.js";
import { mockEmbedder } from "../embed.js";

const open = () => {
  const db = new DatabaseSync(":memory:");
  return { db: nodeSqlite(db), close: () => db.close() };
};

describe("retrieval eval", () => {
  it("answers every keyword, stem, partial-word and page question without vectors", async () => {
    const s = await scoreRetrieval(PROFILE_PROBE, { open });
    for (const t of ["keyword", "stem", "partial", "page"]) expect(s.byType[t]!.recall).toBe(1);
    expect(s.recall).toBeGreaterThan(0.7);
  });

  it("flips each stage and restores the defaults afterwards", async () => {
    const before = structuredClone(RANKING.stages);
    const scores = await ablateRetrieval(PROFILE_PROBE, { open, embed: mockEmbedder() });
    expect(scores.map((s) => s.config)).toEqual([
      "default",
      "no fullText",
      "no trigram",
      "no entities",
      "no journal",
      "no vectors",
      "with mmr",
      "vectors only",
    ]);
    expect(scores.find((s) => s.config === "no trigram")!.byType.partial!.recall).toBe(0);
    expect(RANKING.stages).toEqual(before);
    expect(retrievalReport(scores)).toMatch(/^config +recall@8/);
  });
});

/// <reference types="bun" />
import { Database } from "bun:sqlite";
import { bunSqlite } from "../src/adapters/bun-sqlite.js";
import type { Embedder } from "../src/recall/embed.js";
import { ablateRetrieval, PROFILE_PROBE, retrievalReport } from "../src/eval/index.js";
import { ollamaEmbedder, openaiEmbedder, voyageEmbedder } from "../src/integrations/embeddings.js";
import { transformersEmbedder } from "../src/integrations/transformers.js";

const model = process.env.XAVIER_EMBED_MODEL;
const dims = process.env.XAVIER_EMBED_DIMS ? Number(process.env.XAVIER_EMBED_DIMS) : undefined;
const o = { ...(model ? { model } : {}), ...(dims ? { dims } : {}) };
const make: Record<string, () => Embedder> = {
  transformers: () => transformersEmbedder(o),
  ollama: () => ollamaEmbedder(o),
  openai: () => openaiEmbedder(o),
  voyage: () => voyageEmbedder(o),
};
const name = process.env.XAVIER_EMBED;
const factory = name ? make[name] : undefined;
if (name && !factory) {
  console.error(`XAVIER_EMBED is one of ${Object.keys(make).join(", ")}`);
  process.exit(2);
}
const embed = factory?.();
const scores = await ablateRetrieval(PROFILE_PROBE, {
  open: () => {
    const sqlite = new Database(":memory:");
    return { db: bunSqlite(sqlite), close: () => sqlite.close() };
  },
  ...(embed ? { embed } : {}),
});
console.log(
  `Probe "${PROFILE_PROBE.name}": ${PROFILE_PROBE.facts.length} facts, ${PROFILE_PROBE.queries.length} questions; ${embed ? `vectors from ${embed.id}` : "no vectors"}\n`,
);
console.log(retrievalReport(scores));

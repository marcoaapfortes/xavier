/// <reference types="bun" />
import { Database } from "bun:sqlite";
import { bunSqlite } from "../src/adapters/bun-sqlite.js";
import {
  CORE_SCENARIOS,
  GARDENER_SCENARIOS,
  PROACTIVE_SCENARIOS,
  SIGNAL_SCENARIOS,
  formatScenario,
  report,
  runScenarios,
} from "../src/eval/index.js";
import { anthropicModel } from "../src/integrations/anthropic.js";
import { OPENROUTER, openaiModel } from "../src/integrations/openai.js";
import type { Model } from "../src/core/model.js";

const env = process.env;
let model: (name: string, maxTokens?: number) => Model;
let defaults: [background: string, agent: string];
if (env.OPENROUTER_API_KEY) {
  model = (name, maxTokens) =>
    openaiModel(name, {
      baseUrl: OPENROUTER,
      apiKey: env.OPENROUTER_API_KEY,
      maxTokens,
      headers: { "X-Title": "Xavier evals" },
    });
  defaults = ["anthropic/claude-haiku-5.5", "anthropic/claude-haiku-5.5"];
} else if (env.ANTHROPIC_API_KEY) {
  model = (name, maxTokens) => anthropicModel(name, { maxTokens });
  defaults = ["claude-haiku-5-5", "claude-sonnet-5-5"];
} else {
  console.error("Set OPENROUTER_API_KEY or ANTHROPIC_API_KEY (in .env) to run the evals against real models.");
  process.exit(2);
}
const background = model(env.XAVIER_EVAL_MODEL ?? defaults[0]);
const agent = model(env.XAVIER_EVAL_AGENT ?? defaults[1], 512);
console.error(`background: ${background.id}, agent: ${agent.id}`);
const names = process.argv.slice(2);
const all = [...CORE_SCENARIOS, ...PROACTIVE_SCENARIOS, ...SIGNAL_SCENARIOS, ...GARDENER_SCENARIOS];
const scenarios = names.length ? all.filter((s) => names.includes(s.name)) : all;

const concurrency = Math.max(1, Number(env.XAVIER_EVAL_CONCURRENCY ?? 6) || 6);
const results = await runScenarios(scenarios, {
  open: () => {
    const sqlite = new Database(":memory:");
    return { db: bunSqlite(sqlite), close: () => sqlite.close() };
  },
  models: { postTurn: background, reviewer: background, gardener: background, agent },
  concurrency,
  onResult: (r) => console.error(formatScenario(r)),
  onEvent: (e) => {
    if (process.env.XAVIER_EVAL_VERBOSE && (e.type === "rejected" || e.type === "run"))
      console.error(JSON.stringify(e));
  },
});
console.log(report(results));
const calls = results.reduce((s, r) => s + r.calls, 0);
const tokens = results.reduce((s, r) => s + r.tokens, 0);
const cached = results.reduce((s, r) => s + (r.cacheReadTokens ?? 0), 0);
console.log(`totals: ${calls} calls, ${tokens} tokens${cached ? `, ${cached} cached` : ""}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);

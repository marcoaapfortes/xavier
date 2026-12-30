import { runScenario } from "./harness-run.js";
import type { EvalOptions, Scenario, ScenarioResult } from "./harness-types.js";

export { leaks } from "./harness-checks.js";
export { runScenario } from "./harness-run.js";
export type {
  AppEvent,
  Ask,
  BriefCheck,
  Call,
  Check,
  Declare,
  EvalModels,
  EvalOptions,
  Forget,
  Said,
  Scenario,
  ScenarioResult,
  Snapshot,
  StateExpectation,
  Turn,
  Values,
  WorldItem,
} from "./harness-types.js";

export async function runScenarios(list: Scenario[], opts: EvalOptions): Promise<ScenarioResult[]> {
  const limit = Math.max(1, Math.min(opts.concurrency ?? 1, list.length || 1));
  const out = new Array<ScenarioResult>(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      const s = list[i];
      if (!s) continue;
      const r = await runScenario(s, opts);
      out[i] = r;
      opts.onResult?.(r);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return out;
}

/** Formats one scenario result (header line + any failure details). */
export function formatScenario(r: ScenarioResult): string {
  const passed = r.checks.filter((c) => c.ok).length;
  const cached = r.cacheReadTokens ? `, ${r.cacheReadTokens} cached` : "";
  const lines = [
    `${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${passed}/${r.checks.length} checks, ${r.calls} calls, ~${r.tokens} tokens${cached})`,
  ];
  if (r.error) lines.push(`      error: ${r.error.split("\n")[0]}`);
  for (const c of r.checks) if (!c.ok) lines.push(`      ✗ ${c.name}${c.detail ? `: ${c.detail.slice(0, 200)}` : ""}`);
  return lines.join("\n");
}

/** A plain-text report: one line per scenario, then the failed checks. */
export function report(results: ScenarioResult[]): string {
  const lines = results.map(formatScenario);
  const ok = results.filter((r) => r.ok).length;
  lines.push(`${ok}/${results.length} scenarios passed`);
  return lines.join("\n");
}

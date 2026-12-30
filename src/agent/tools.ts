import { hiddenLeadTools } from "../core/runtime.js";
import { forgetTool, howtoTool, suggestTool, relationshipTool, taskTool } from "./tools-actions.js";
import { type MemoryTool, type Scope, type ToolBinding, ToolContext, type ToolDeps } from "./tools-helpers.js";
import { readTool, searchTool } from "./tools-read.js";
import { writeTool } from "./tools-write.js";

export {
  type JsonSchema,
  LEAD_KINDS,
  type MemoryTool,
  SCOPES,
  type Scope,
  type ToolBinding,
  type ToolDeps,
} from "./tools-helpers.js";
export { explainEntry } from "./tools-read.js";
export { leadEntry, leadPatch, provisionalSignals } from "./tools-write.js";

/**
 * The tools for a scope (§3.6). `write` is the lead's set (§8). Tool definitions are paid
 * on every turn, so the set is small and the descriptions short (§3.1): `memory_task` needs
 * proactivity, `memory_relationship` needs `attention: "personal"`, and
 * `memory_write` is left out when post-turn capture does the writing, unless the binding sets `includeWrite`.
 */
export function toolsFor(scope: Scope, deps: ToolDeps, binding: ToolBinding): MemoryTool[] {
  const ctx = new ToolContext(deps, binding);
  if (scope === "read") return [searchTool(ctx), readTool(ctx)];
  if (scope === "propose") return [searchTool(ctx), suggestTool(ctx), howtoTool(ctx)];
  const hidden = hiddenLeadTools(deps.rt.opts, binding.includeWrite);
  return [
    searchTool(ctx),
    readTool(ctx),
    writeTool(ctx),
    relationshipTool(ctx),
    ...(deps.rt.opts.proactive === "off" ? [] : [taskTool(ctx)]),
    forgetTool(ctx),
  ].filter((t) => !hidden.includes(t.name));
}

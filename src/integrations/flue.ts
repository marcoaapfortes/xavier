import {
  observe,
  useAgentFinish,
  useAgentStart,
  useDelivery,
  useInstruction,
  useResponseFinish,
  useTool,
} from "@flue/runtime";
import * as v from "valibot";
import type { JsonSchema, Scope } from "../agent/tools.js";
import type { Memory } from "../core/memory.js";
import { gateForget, messageText } from "./prompt.js";

export interface FlueOptions {
  /** The agent's `id` prop. Xavier keeps this conversation under it. */
  id: string;
  /** The user this conversation is with. Default: "me", for an app with one user. */
  user?: string;
  /** Default: "lead". */
  agentId?: string;
  /** Default: "write", for an agent talking directly to the user (§3.6). */
  scope?: Scope;
  /** Whether the model gets the memory tools. Default: true. */
  tools?: boolean;
  /** Log user and assistant messages, so facts are saved from them. Default: true. */
  log?: boolean;
}

const replies = new Map<string, string>();
const live = new Set<string>();
const caches = new WeakMap<Memory, { blocks: Map<string, string>; said: Map<string, string>; forgets: number }>();
let watching = false;

/**
 * Memory for a Flue agent, one hook in the agent function:
 *
 * ```ts
 * 'use agent';
 * const memory = await openMemory();
 *
 * export function Assistant({ id }: AgentProps) {
 *   useModel("anthropic/claude-sonnet-4-6");
 *   useXavier(memory, { id });
 *   return "You are a helpful assistant.";
 * }
 * ```
 *
 * It adds what Xavier knows before the model reads each message, lends the memory tools, and
 * saves each message and reply. Flue builds the instructions before any hook can load data, so a
 * conversation's first message in this process gets its memory as a signal, and later ones get it
 * in the instructions (kept for the 1,000 most recent conversations, and dropped after a memory
 * write or any forget, so the next message gets a fresh signal). Flue hands no hook the reply, so
 * an observer keeps the model's last text, and a hook Flue runs twice logs its message once. Flue
 * keeps its own transcript, so a forgotten fact still shows in this conversation's history; new
 * conversations never see it. Give each agent its own ids: two agents that use one id at the
 * same time share a Xavier session, and each may log the other's reply.
 */
export function useXavier(memory: Memory, opts: FlueOptions): void {
  const { id } = opts;
  const user = opts.user ?? "me";
  const logs = opts.log !== false;
  const message = useDelivery();

  const cache = cacheOf(memory);
  const key = `${user}\n${id}`;
  const shown = cache.blocks.get(key);

  useAgentStart(async (ctx) => {
    watchReplies();
    const forgets = cache.forgets;
    replies.delete(id);
    live.add(id);
    if (logs && message.kind === "user" && cache.said.get(key) !== message.body) {
      await log(memory, id, user, "user", message.body);
      remember(cache.said, key, message.body);
    }
    const { skill, stable, ephemeral } = await memory.promptParts({ user, message: message.body, tools: opts.tools });
    if (cache.forgets === forgets) remember(cache.blocks, key, `${skill}\n\n${stable}`);
    const body = shown ? ephemeral : [skill, stable, ephemeral].filter(Boolean).join("\n\n");
    if (body) ctx.append({ kind: "signal", type: "xavier.memory", tagName: "memory_turn", body });
  });
  useAgentFinish(async () => {
    const reply = replies.get(id);
    replies.delete(id);
    if (logs && reply) await log(memory, id, user, "assistant", reply);
    if (reply) cache.said.delete(key);
  });
  useResponseFinish(() => {
    live.delete(id);
  });

  if (shown) useInstruction(shown);
  if (opts.tools === false) return;
  const { tools } = memory.forAgent({
    agentId: opts.agentId ?? "lead",
    user,
    scope: opts.scope ?? "write",
    sessionId: id,
  });
  const said = message.kind === "user" ? [{ role: "user", content: message.body }] : [];
  for (const t of gateForget(tools, said)) {
    useTool({
      name: t.name,
      description: t.description,
      input: valibot(t.parameters) as v.GenericSchema<Record<string, unknown>>,
      run: ({ data }) => {
        if (t.name === "memory_write" || t.name === "memory_forget") cache.blocks.delete(key);
        return t.execute(data);
      },
    });
  }
}

function remember(map: Map<string, string>, key: string, value: string): void {
  map.delete(key);
  map.set(key, value);
  const oldest = map.keys().next().value;
  if (map.size > 1000 && oldest !== undefined) map.delete(oldest);
}

function cacheOf(memory: Memory) {
  let cache = caches.get(memory);
  if (!cache) {
    const fresh = { blocks: new Map<string, string>(), said: new Map<string, string>(), forgets: 0 };
    memory.onForget(() => {
      fresh.blocks.clear();
      fresh.forgets++;
    });
    caches.set(memory, fresh);
    cache = fresh;
  }
  return cache;
}

function watchReplies(): void {
  if (watching) return;
  watching = true;
  observe((event, ctx) => {
    if (event.type !== "turn" || event.purpose !== "agent" || event.isError || !live.has(ctx.id)) return;
    const text = event.response.output ? messageText(event.response.output) : "";
    if (text.trim()) replies.set(ctx.id, text);
    else replies.delete(ctx.id);
  });
}

async function log(memory: Memory, sessionId: string, user: string, role: "user" | "assistant", content: string) {
  if (content.trim()) await memory.sessions.log(sessionId, { role, content, user });
}

function valibot(s: JsonSchema): v.GenericSchema {
  const required = Array.isArray(s.required) ? (s.required as string[]) : [];
  const props = (s.properties ?? {}) as Record<string, JsonSchema>;
  const base: v.GenericSchema = Array.isArray(s.enum)
    ? v.picklist(s.enum as string[])
    : s.type === "string"
      ? v.string()
      : s.type === "boolean"
        ? v.boolean()
        : s.type === "object"
          ? v.looseObject(
              Object.fromEntries(
                Object.entries(props).map(([k, p]) => [k, required.includes(k) ? valibot(p) : v.optional(valibot(p))]),
              ),
            )
          : v.unknown();
  return typeof s.description === "string" ? v.pipe(base, v.description(s.description)) : base;
}

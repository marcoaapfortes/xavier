import type { InputProcessor, OutputProcessor } from "@mastra/core/processors";
import { createTool } from "@mastra/core/tools";
import type { Scope } from "../agent/tools.js";
import type { Memory } from "../core/memory.js";
import { gateForget, promptMemory, type PromptOptions } from "./prompt.js";

export interface MastraOptions extends Pick<PromptOptions, "cache" | "log" | "tools"> {
  /** Default: the `resource` of the call's `memory` option. */
  user?: string;
  /** Default: the `thread` of the call's `memory` option. */
  sessionId?: string;
  /** Default: "lead". */
  agentId?: string;
  /** Default: "write", for an agent talking directly to the user (§3.6). */
  scope?: Scope;
}

type Turn = ReturnType<typeof promptMemory>;

const STATE = "xavier";

/**
 * Memory for a Mastra agent. It reads the prompt and the reply, so it goes in both lists:
 *
 * ```ts
 * const memory = xavier(await openMemory());
 * const agent = new Agent({ ..., inputProcessors: [memory], outputProcessors: [memory] });
 * await agent.generate("Hi", { memory: { resource: "ana", thread: "chat-1" } });
 * ```
 */
export function xavier(memory: Memory, opts: MastraOptions = {}): InputProcessor & OutputProcessor {
  return {
    id: "xavier",
    processInputStep({ messages, state, tools }) {
      const last = messages.at(-1);
      const subject = opts.user ?? last?.resourceId;
      const sessionId = opts.sessionId ?? last?.threadId;
      if (!subject) throw new Error('Xavier needs to know the user: pass memory: { resource: "<user id>", thread }');
      state[STATE] ??= promptMemory(memory, { ...opts, user: subject, sessionId });
      if (opts.tools === false) return {};
      const agent = memory.forAgent({
        agentId: opts.agentId ?? "lead",
        user: subject,
        scope: opts.scope ?? "write",
        ...(sessionId ? { sessionId } : {}),
      });
      const added = gateForget(
        agent.tools,
        messages.map((m) => ({ role: m.role, content: m.content.parts })),
      ).map((t) => [
        t.name,
        createTool({
          id: t.name,
          description: t.description,
          inputSchema: t.parameters,
          execute: (args: unknown) => t.execute(args),
        }),
      ]);
      return { tools: { ...tools, ...(Object.fromEntries(added) as Record<string, unknown>) } };
    },
    async processLLMRequest({ prompt, state }) {
      return { prompt: await (state[STATE] as Turn).before(prompt) };
    },
    async processOutputResult({ messages, state, result }) {
      await (state[STATE] as Turn | undefined)?.after(result.text);
      return messages;
    },
  };
}

import type { MemoryProvider } from "eve/memory";
import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import type { Memory } from "../core/memory.js";
import { messageText } from "./prompt.js";

interface Turn {
  sessionId: string;
  turnId: string;
  user: string;
  said: string;
  assistant: string;
}

/**
 * Memory for an Eve agent, the whole of `agent/memory/xavier.ts`:
 *
 * ```ts
 * export default defineMemory({
 *   ...xavier(() => openMemory({ capture: "post-turn" })),
 *   scope: byPrincipal,
 * });
 * ```
 *
 * Eve's scope is the subject. `open` runs once, on the first message, so building the app
 * touches no database.
 */
export function xavier(open: () => Promise<Memory>): { provider: MemoryProvider; supersede: "append" } {
  let opened: Promise<Memory> | undefined;
  const memory = () =>
    (opened ??= open().catch((err: unknown) => {
      opened = undefined;
      throw err;
    }));
  const provider: MemoryProvider = {
    recall: {
      async "turn.started"({ memory: slot, turn }) {
        const message = texts(turn.input, "user");
        const parts = await (await memory()).promptParts({ user: slot.scope.key, message });
        return {
          messages: [
            { id: "skill", content: parts.skill },
            { id: "memory", content: parts.stable },
            ...(parts.ephemeral ? [{ id: "turn", content: parts.ephemeral }] : []),
          ],
        };
      },
    },
    capture: {
      async "turn.completed"({ memory: slot, session, turn, messages }) {
        const reply = messages.slice(messages.map((m) => m.role).lastIndexOf("user") + 1);
        await save(await memory(), {
          sessionId: session.id,
          turnId: turn.id,
          user: slot.scope.key,
          said: texts(turn.input, "user"),
          assistant: texts(reply, "assistant"),
        });
      },
      async "compaction.requested"({ session }) {
        await (await memory()).review(session.id);
      },
    },
    async tools({ memory: slot, session }) {
      const { tools } = (await memory()).forAgent({
        agentId: "lead",
        user: slot.scope.key,
        sessionId: session.id,
      });
      return Object.fromEntries(
        tools.map((t) => [
          t.name,
          defineTool({
            description: t.description,
            inputSchema: t.parameters as { type: "object" },
            ...(t.name === "memory_forget" ? { approval: always() } : {}),
            execute: (args: unknown) => t.execute(args),
          }),
        ]),
      );
    },
  };
  return { provider, supersede: "append" };
}

async function save(memory: Memory, { sessionId, turnId, user, said, assistant }: Turn): Promise<void> {
  if (said.trim()) await memory.sessions.log(sessionId, { role: "user", content: said, user, key: `${turnId}:user` });
  if (assistant.trim()) {
    await memory.sessions.log(sessionId, { role: "assistant", content: assistant, user, key: `${turnId}:assistant` });
  }
  await memory.idle();
}

function texts(messages: readonly { role: string; content: unknown }[], role: string): string {
  return messages
    .filter((m) => m.role === role)
    .map(messageText)
    .filter(Boolean)
    .join("\n");
}

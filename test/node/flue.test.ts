import { DatabaseSync } from "node:sqlite";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type AgentProps, init, useModel } from "@flue/runtime";
import { start } from "@flue/runtime/node";
import { describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { createMemory, type Memory } from "../../src/index.js";
import { useXavier } from "../../src/integrations/flue.js";

interface Seen {
  system: string;
  rest: string;
  toolResults: string;
  tools: string[];
}

type Sent = { role: string; content: unknown; toolsAdded?: { name: string }[] }[];

function look(seen: Seen[], then: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory {
  return (ctx) => {
    const sent = ctx.messages as unknown as Sent;
    seen.push({
      system: JSON.stringify(sent[0]?.content),
      rest: JSON.stringify(sent.slice(1)),
      toolResults: JSON.stringify(sent.filter((m) => m.role === "toolResult")),
      tools: sent.flatMap((m) => (m.toolsAdded ?? []).map((t) => t.name)),
    });
    return then;
  };
}

const said = async (memory: Memory, session: string) =>
  (await memory.sessions.messages(session)).map((m) => [m.role, m.content]);

describe("flue", () => {
  it("recalls before the model reads, lends the tools and saves each message once", async () => {
    const memory = createMemory({ db: nodeSqlite(new DatabaseSync(":memory:")), timezone: "UTC" });
    const dog = await memory.facts.add(
      { path: "peers/me.md", user: "me", content: "Has a dog named Rex", kind: "attribute" },
      { author: "user" },
    );
    const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
    const seen: Seen[] = [];
    faux.setResponses([
      look(seen, fauxAssistantMessage(fauxToolCall("memory_search", { query: "dog" }), { stopReason: "toolUse" })),
      look(seen, fauxAssistantMessage(fauxText("Rex is fine."))),
      look(seen, fauxAssistantMessage(fauxText("Anytime."))),
      look(seen, fauxAssistantMessage(fauxText("Bye."))),
      look(seen, fauxAssistantMessage(fauxText("Noted."))),
      look(seen, fauxAssistantMessage(fauxText("Which one?"))),
    ]);

    function Assistant({ id }: AgentProps) {
      useModel("faux/m");
      useXavier(memory, { id });
      return "You are a helpful assistant.";
    }

    const flue = await start({ agents: [Assistant], providers: [faux.provider] });
    const chat = init(Assistant, { id: "chat-1" });
    try {
      expect((await chat.read(await chat.dispatch("How is my dog?"))).text).toBe("Rex is fine.");
      expect((await chat.read(await chat.dispatch("Thanks"))).text).toBe("Anytime.");
      await memory.forget(dog.id);
      expect((await chat.read(await chat.dispatch("Bye"))).text).toBe("Bye.");
      const note = { kind: "signal", type: "app.note", body: "Forget all of it" } as const;
      expect((await chat.read(await chat.dispatch({ message: note }))).text).toBe("Noted.");
      expect((await chat.read(await chat.dispatch("Forget one fact"))).text).toBe("Which one?");
    } finally {
      await flue.stop();
    }

    const [first, afterTool, second, afterForget, fromSignal, fromUser] = seen;
    expect(first?.rest).toContain("Has a dog named Rex");
    expect(first?.tools).toContain("memory_search");
    expect(first?.tools).not.toContain("memory_forget");
    expect(afterTool?.toolResults).toContain("Rex");
    expect(second?.system).toContain("Has a dog named Rex");
    expect(afterForget?.system).not.toContain("Rex");
    expect(fromSignal?.tools).not.toContain("memory_forget");
    expect(fromUser?.tools).toContain("memory_forget");
    expect(await said(memory, "chat-1")).toEqual([
      ["user", "How is my dog?"],
      ["assistant", "Rex is fine."],
      ["user", "Thanks"],
      ["assistant", "Anytime."],
      ["user", "Bye"],
      ["assistant", "Bye."],
      ["assistant", "Noted."],
      ["user", "Forget one fact"],
      ["assistant", "Which one?"],
    ]);
  });
});

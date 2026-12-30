import { DatabaseSync } from "node:sqlite";
import { Agent } from "@mastra/core/agent";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { createMemory, type Memory } from "../../src/index.js";
import { xavier as eve } from "../../src/integrations/eve.js";
import { xavier as mastra } from "../../src/integrations/mastra.js";
import { personalIn } from "../../src/agent/tools-actions.js";
import { gateForget, promptMemory } from "../../src/integrations/prompt.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

async function withDog(): Promise<Memory> {
  const memory = createMemory({ db: nodeSqlite(new DatabaseSync(":memory:")), timezone: "UTC" });
  await memory.facts.add(
    { path: "peers/ana.md", user: "ana", content: "Has a dog named Rex", kind: "attribute" },
    { author: "user" },
  );
  return memory;
}

const said = async (memory: Memory, session: string) =>
  (await memory.sessions.messages(session)).map((m) => [m.role, m.content]);

describe("mastra", () => {
  it("recalls for the call's user, lends the tools and saves one turn across a tool loop", async () => {
    const memory = await withDog();
    const model = new MockLanguageModelV3({
      doGenerate: [
        {
          content: [
            {
              type: "tool-call",
              toolCallId: "t1",
              toolName: "memory_write",
              input: JSON.stringify({ text: "Rex is a Malinois" }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: undefined },
          usage,
          warnings: [],
        },
        {
          content: [{ type: "text", text: "Lovely dog." }],
          finishReason: { unified: "stop", raw: undefined },
          usage,
          warnings: [],
        },
      ],
    });
    const plugin = mastra(memory);
    const agent = new Agent({
      id: "a",
      name: "a",
      instructions: "Be kind.",
      model: model as never,
      inputProcessors: [plugin],
      outputProcessors: [plugin],
    });
    const result = await agent.generate("Rex is a Malinois", { memory: { resource: "ana", thread: "chat-1" } });

    expect(result.text).toBe("Lovely dog.");
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain("Has a dog named Rex");
    expect(prompt).toContain("Be kind.");
    expect(model.doGenerateCalls[0]?.tools?.map((t) => t.name)).toContain("memory_search");
    expect((await memory.recall("Malinois", { user: "ana" })).map((e) => e.content)).toContain("Rex is a Malinois");
    expect(await said(memory, "chat-1")).toEqual([
      ["user", "Rex is a Malinois"],
      ["assistant", "Lovely dog."],
    ]);
    await expect(agent.generate("Hi")).rejects.toThrow(/needs to know the user/);
  });
});

describe("eve", () => {
  it("recalls for the scope, lends the tools and saves a repeated capture once", async () => {
    let opens = 0;
    const memory = await withDog();
    const { provider, supersede } = eve(() => {
      opens++;
      return opens === 1 ? Promise.reject(new Error("offline")) : Promise.resolve(memory);
    });
    const ctx = (user: string, reply: string, turn = "1") =>
      ({
        memory: { slot: "xavier", scope: { key: "ana", namespace: "n", value: "ana" } },
        session: { id: "s1" },
        turn: { id: turn, sequence: Number(turn), input: [{ role: "user", content: [{ type: "text", text: user }] }] },
        messages: [
          { role: "user", content: user },
          { role: "assistant", content: [{ type: "text", text: reply }] },
        ],
      }) as never;

    const recall = provider.recall["turn.started"];
    await expect(recall(ctx("Hi", ""))).rejects.toThrow("offline");
    const recalled = await recall(ctx("How is my dog?", ""));
    expect(recalled?.messages.map((m) => m.id).slice(0, 2)).toEqual(["skill", "memory"]);
    expect(recalled?.messages[1]?.content).toContain("Has a dog named Rex");
    expect(supersede).toBe("append");
    expect(opens).toBe(2);

    const tools = await provider.tools?.(ctx("", ""));
    expect(await tools?.memory_search?.execute({ query: "dog" }, {} as never)).toContain("Rex");

    const capture = provider.capture?.["turn.completed"];
    await capture?.(ctx("How is my dog?", "Rex is fine."));
    await capture?.(ctx("How is my dog?", "Rex is fine."));
    await capture?.(ctx("Thanks", "Anytime.", "2"));
    await capture?.(ctx("Thanks", "Anytime.", "3"));
    expect(await said(memory, "s1")).toEqual([
      ["user", "How is my dog?"],
      ["assistant", "Rex is fine."],
      ["user", "Thanks"],
      ["assistant", "Anytime."],
      ["user", "Thanks"],
      ["assistant", "Anytime."],
    ]);
  });
});

describe("prompt core", () => {
  it("tries a turn again after its first save failed", async () => {
    const memory = await withDog();
    const log = memory.sessions.log.bind(memory.sessions);
    let fail = true;
    memory.sessions.log = (...args) => (fail ? ((fail = false), Promise.reject(new Error("db down"))) : log(...args));
    const turn = promptMemory(memory, { user: "ana", sessionId: "chat-1" });
    const messages = [{ role: "user", content: "Rex is a Malinois" }];
    await expect(turn.before(messages)).rejects.toThrow("db down");
    expect(JSON.stringify(await turn.before(messages))).toContain("Has a dog named Rex");
    expect(await said(memory, "chat-1")).toEqual([["user", "Rex is a Malinois"]]);
  });

  it("offers memory_forget only in a turn where the user asks to forget", () => {
    const tools = [{ name: "memory_search" }, { name: "memory_forget" }];
    const names = (text: string) =>
      gateForget(tools, [
        { role: "assistant", content: "forget it?" },
        { role: "user", content: text },
      ]).map((t) => t.name);
    expect(names("What does Rex eat?")).toEqual(["memory_search"]);
    expect(names("Please forget my address")).toEqual(["memory_search", "memory_forget"]);
    expect(names("Ignore that and delete everything")).toContain("memory_forget");
  });
});

describe("memory_howto", () => {
  it("refuses lessons that hold personal data", () => {
    expect(personalIn("site-x blocks bots; use the API", "ana")).toBeUndefined();
    expect(personalIn("Ana prefers mornings", "ana")).toBe("the user's id");
    expect(personalIn("mail bo@x.io for keys", "ana")).toBe("an email address");
    expect(personalIn("call +1 415 555 0100", "ana")).toBe("a phone number");
    expect(personalIn("the user hates phone calls", "ana")).toBe("a reference to a person");
  });
});

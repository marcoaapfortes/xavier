import { DatabaseSync } from "node:sqlite";
import { generateText, simulateReadableStream, streamText, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import {
  createMemory,
  mockModel,
  PEER_CARD_MAX,
  SchemaError,
  ValidationError,
  type Actor,
  type MemoryOptions,
} from "../../src/index.js";
import { xavier, xavierMiddleware } from "../../src/integrations/ai-sdk.js";
import { openChapter } from "../../src/storage/chapters.js";

const USER: Actor = { author: "user" };
const PEER = { path: "peers/ana.md", user: "ana" };
const CACHED = { anthropic: { cacheControl: { type: "ephemeral" } } };
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const finishReason = { unified: "stop" as const, raw: undefined };

const opened: DatabaseSync[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

function setup(opts: Partial<MemoryOptions> = {}) {
  const sqlite = new DatabaseSync(":memory:");
  opened.push(sqlite);
  const db = nodeSqlite(sqlite);
  const memory = createMemory({ db, maintenance: "scheduled", ...opts });
  const model = new MockLanguageModelV4({
    doGenerate: { content: [{ type: "text", text: "Noted!" }], finishReason, usage, warnings: [] },
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "1" },
            { type: "text-delta", id: "1", delta: "Streamed!" },
            { type: "text-end", id: "1" },
            { type: "finish", finishReason, usage },
          ],
        }),
      }),
  });
  return { memory, model, db };
}

describe("xavier (AI SDK)", () => {
  it("injects cached instructions and logs both sides", async () => {
    const { memory, model } = setup();
    const wrap = (sessionId: string) => xavier(model, memory, { user: "ana", sessionId });
    const first = wrap("s1");
    await Promise.all([
      generateText({ model: first, prompt: "I have a dog" }),
      generateText({ model: wrap("s2"), prompt: "I have a cat" }),
    ]);
    await streamText({ model: first, prompt: "Anything else?" }).text;

    const { skill, stable } = await memory.promptParts({ user: "ana", tools: false });
    expect(model.doGenerateCalls[0]?.prompt.slice(0, 2)).toEqual([
      { role: "system", content: skill, providerOptions: CACHED },
      { role: "system", content: stable, providerOptions: CACHED },
    ]);
    expect((await memory.sessions.messages("s1")).map((m) => [m.role, m.content])).toEqual([
      ["user", "I have a dog"],
      ["assistant", "Noted!"],
      ["user", "Anything else?"],
      ["assistant", "Streamed!"],
    ]);
  });

  it("names no memory tool without tools, and covers them with xavier() or tools: true", async () => {
    const { memory, model } = setup({
      attention: "personal",
      budgets: { peer: 40, rules: 20 },
      skills: { lead: { extend: "Call the user Captain." } },
    });
    await memory.migrate();
    for (let i = 0; i < 12; i++) {
      await memory.facts.add({ ...PEER, content: `Enjoys hobby number ${i}`, kind: "preference" }, USER);
      await memory.facts.add({ ...PEER, content: `Never mention topic ${i}`, kind: "instruction" }, USER);
    }
    const opts = { user: "ana", sessionId: "s1" };
    const mem = xavierMiddleware(memory, opts);
    const models = [
      xavier(model, memory, opts),
      wrapLanguageModel({ model, middleware: mem.middleware }),
      xavier(model, memory, { ...opts, tools: true }),
    ];
    for (const m of models) await generateText({ model: m, prompt: "What do I enjoy?" });
    const [bare, full, optedIn] = model.doGenerateCalls.map((c) => JSON.stringify(c.prompt));

    expect(bare).not.toMatch(/memory_(search|read|write|watch|forget|relationship|chapter)/);
    expect(bare).toContain("answer directly from the `<memory>` block");
    expect(bare).toContain("more rules not shown)");
    expect(bare).toContain("Also stored, not shown here");
    expect(bare).toContain("Call the user Captain.");
    for (const text of [full, optedIn]) for (const name of Object.keys(mem.tools)) expect(text).toContain(name);
    expect(xavierMiddleware(memory, { ...opts, tools: false }).tools).toEqual({});
  });

  it("marks no cache breakpoints with cache: false, and hides forgotten messages", async () => {
    const { memory, model } = setup();
    const ana = xavier(model, memory, { user: "ana", sessionId: "s1", cache: false });
    await generateText({ model: ana, prompt: "I moved to Quixada" });
    const [said] = await memory.sessions.messages("s1");
    const entry = await memory.facts.add(
      { ...PEER, content: "Moved to Quixada", kind: "attribute", originMsgIds: said ? [said.id] : [] },
      USER,
    );
    await memory.forget(entry.id);
    await generateText({
      model: ana,
      messages: [
        { role: "user", content: "I moved to Quixada" },
        { role: "user", content: "Where do I live?" },
      ],
    });
    const sent = JSON.stringify(model.doGenerateCalls[1]?.prompt);
    expect(sent).toContain("[forgotten]");
    expect(sent).not.toContain("Quixada");
    expect(sent).not.toContain("cacheControl");
  });

  it("needs no migrate(), retries one that failed, and leaves the schema alone with autoMigrate: false", async () => {
    const manual = setup({ autoMigrate: false });
    const refused = xavier(manual.model, manual.memory, { user: "ana" });
    await expect(generateText({ model: refused, prompt: "hi" })).rejects.toThrow(SchemaError);

    const { memory, model, db } = setup();
    vi.spyOn(db, "execute").mockRejectedValueOnce(new Error("database is down"));
    const auto = xavier(model, memory, { user: "ana" });
    await expect(generateText({ model: auto, prompt: "hi" })).rejects.toThrow("database is down");
    expect((await generateText({ model: auto, prompt: "hi" })).text).toBe("Noted!");
  });

  it("reviews with the chat model when no reviewer is configured, and keeps one that is", async () => {
    const review = async (opts: Partial<MemoryOptions>) => {
      const { memory, model } = setup(opts);
      await generateText({
        model: xavier(model, memory, { user: "ana", sessionId: "s1" }),
        prompt: "I have a dog",
      });
      await memory.review("s1").catch(() => undefined);
      return model.doGenerateCalls.length;
    };
    const reviewer = mockModel(() => ({}));
    expect(await review({})).toBeGreaterThan(1);
    expect(await review({ models: { reviewer } })).toBe(1);
    expect(reviewer.calls.length).toBeGreaterThan(0);
  });
});

describe("memory.profile", () => {
  it("splits the peer card, keeps confirmed rules apart, and follows a merge", async () => {
    const { memory, db } = setup({ attention: "personal" });
    await memory.migrate();
    expect(await memory.profile("ana")).toEqual({ static: [], dynamic: [], rules: [], chapter: null });
    const add = (content: string, kind: "attribute" | "goal" | "instruction", actor = USER) =>
      memory.facts.add({ ...PEER, content, kind }, actor);
    await add("Prefers email", "instruction", { author: "reviewer" });
    await add("Has a dog", "attribute");
    await add("Wants a bigger flat", "goal");
    await add("Wants to run a marathon", "goal");
    await add("Never call before 9am", "instruction");
    await openChapter({ db, ns: "default", now: () => new Date() }, "ana", "Berlin", USER);

    const profile = await memory.profile("ana");
    const texts = (entries: { content: string }[]) => entries.map((e) => e.content);
    expect(texts(profile.static)).toEqual(["Has a dog", "Prefers email"]);
    expect(texts(profile.dynamic).sort()).toEqual(["Wants a bigger flat", "Wants to run a marathon"]);
    expect(texts(profile.rules)).toEqual(["Never call before 9am"]);
    expect(profile.chapter?.label).toBe("Berlin");

    await memory.users.merge("ana", "ana-registered");
    expect(await memory.profile("ana")).toEqual(await memory.profile("ana-registered"));
    expect((await memory.profile("ana")).static).toHaveLength(2);
    await expect(memory.profile("")).rejects.toThrow(ValidationError);
  });

  it("caps the card across static and dynamic", async () => {
    const { memory } = setup();
    await memory.migrate();
    for (let i = 0; i < PEER_CARD_MAX + 5; i++) {
      await memory.facts.add({ ...PEER, content: `Fact number ${i}`, kind: i % 2 ? "goal" : "attribute" }, USER);
    }
    const { static: fixed, dynamic } = await memory.profile("ana");
    expect(fixed.length + dynamic.length).toBe(PEER_CARD_MAX);
  });
});

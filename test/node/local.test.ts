import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../../src/cli/commands.js";
import { embedderFromEnv, modelFromEnv, openMemory } from "../../src/cli/local.js";
import { mockModel } from "../../src/index.js";

const KEYS = [
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "XAVIER_MODEL",
  "VOYAGE_API_KEY",
  "AI_GATEWAY_API_KEY",
  "XAVIER_EMBED_MODEL",
  "XAVIER_EMBED_DIMS",
];

describe("openMemory", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "xavier-local-"));
    for (const key of KEYS) vi.stubEnv(key, undefined);
    vi.useFakeTimers({ toFake: ["setInterval", "Date"], now: new Date("2026-10-13T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
  });

  it("opens a private file that is ready to use, in the machine's timezone", async () => {
    const file = join(dir, "new", "memory.db");
    const memory = await openMemory({ db: file });
    expect(await memory.recall("anything")).toEqual([]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await memory.users.get("me")).timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("sends a reminder by itself within a minute of its time", async () => {
    const sent: string[] = [];
    const model = mockModel(() => ({ status: "fired", message: "Time to call Ana." }));
    const memory = await openMemory({
      db: join(dir, "memory.db"),
      model,
      timezone: "UTC",
      onNotification: (text) => void sent.push(text),
    });
    await memory.tasks.create("me", { kind: "reminder", text: "Call Ana", at: "2026-10-13T12:05:00Z" });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await memory.idle();
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await vi.waitFor(() => expect(sent).toEqual(["Time to call Ana."]));
  });

  it("tells the agent that facts save themselves, and that allergies always count", async () => {
    const memory = await openMemory({ db: join(dir, "m.db"), model: mockModel([]), capture: "post-turn" });
    const { skill } = await memory.promptParts({ user: "me" });
    expect(skill).toContain("saved by itself after each reply");
    expect(skill).not.toContain("memory_write");
    expect(skill).toContain("Always save allergies");
    await expect(openMemory({ db: "mysql://localhost/app" })).rejects.toThrow(/postgres:\/\//);
  });

  it("refuses onNotification without a model, and finds one in the environment", async () => {
    await expect(openMemory({ db: join(dir, "m.db"), onNotification: () => undefined })).rejects.toThrow(
      /ANTHROPIC_API_KEY/,
    );
    expect(modelFromEnv({})).toBeUndefined();
    expect(modelFromEnv({ ANTHROPIC_API_KEY: "k" })?.id).toBe("claude-haiku-5-5");
    expect(modelFromEnv({ OPENROUTER_API_KEY: "k", XAVIER_MODEL: "x/y" })?.id).toBe("x/y");
    expect(modelFromEnv({ OPENAI_BASE_URL: "http://localhost:11434/v1", XAVIER_MODEL: "llama" })?.id).toBe("llama");
  });

  it("picks an embedder from the environment, hosted keys before the local model", async () => {
    const id = async (env: Record<string, string>, installed = false) =>
      (await embedderFromEnv(env, () => installed))?.id;
    expect(await id({})).toBeUndefined();
    expect(await id({ ANTHROPIC_API_KEY: "k" })).toBeUndefined();
    expect(await id({ ANTHROPIC_API_KEY: "k" }, true)).toMatch(/^transformers:Xenova\/bge-small/);
    expect(await id({ OPENROUTER_API_KEY: "k" }, true)).toBe("openai:openai/text-embedding-3-small:512");
    expect(await id({ VOYAGE_API_KEY: "k", OPENAI_API_KEY: "k" })).toMatch(/^voyage:/);
    expect(await id({ OPENAI_API_KEY: "k" })).toBe("openai:text-embedding-3-small:512");
    expect(await id({ OPENAI_API_KEY: "k", OPENAI_BASE_URL: "http://localhost:11434/v1" })).toBeUndefined();
    expect(await id({ XAVIER_EMBED: "openai", OPENAI_BASE_URL: "http://localhost:11434/v1" })).toMatch(/^openai:/);
    expect(await id({ XAVIER_EMBED: "ollama" })).toMatch(/^ollama:/);
    expect(await id({ XAVIER_EMBED: "transformers" })).toMatch(/^transformers:/);
    const bge = { OPENROUTER_API_KEY: "k", XAVIER_EMBED_MODEL: "baai/bge-m3", XAVIER_EMBED_DIMS: "1024" };
    expect(await id(bge)).toBe("openai:baai/bge-m3:1024");
    expect((await embedderFromEnv(bge))?.dims).toBe(1024);
    await expect(embedderFromEnv({ XAVIER_EMBED_DIMS: "big" })).rejects.toThrow(/XAVIER_EMBED_DIMS/);
    expect(await id({ XAVIER_EMBED: "off", OPENAI_API_KEY: "k" }, true)).toBeUndefined();
    await expect(embedderFromEnv({ XAVIER_EMBED: "bge" })).rejects.toThrow(/XAVIER_EMBED is one of/);

    const sent: { url: string; body: { model: string } }[] = [];
    vi.stubGlobal("fetch", (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) as { model: string } });
      return Promise.resolve(new Response(JSON.stringify({ data: [{ embedding: [1, 0], index: 0 }] })));
    });
    try {
      await (await embedderFromEnv({ AI_GATEWAY_API_KEY: "k" }))?.embed(["hi"], "query");
      await (await embedderFromEnv({ OPENROUTER_API_KEY: "k" }))?.embed(["hi"], "query");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent.map((s) => [s.url, s.body.model])).toEqual([
      ["https://ai-gateway.vercel.sh/v1/embeddings", "openai/text-embedding-3-small"],
      ["https://openrouter.ai/api/v1/embeddings", "openai/text-embedding-3-small"],
    ]);
  });

  it("embeds with the environment's embedder unless an embed option is given", async () => {
    vi.stubEnv("XAVIER_EMBED", "openai");
    vi.stubEnv("OPENAI_API_KEY", "k");
    const urls: string[] = [];
    const calls: number[] = [];
    vi.stubGlobal("fetch", (url: string, init: { body: string }) => {
      urls.push(url);
      const { input } = JSON.parse(init.body) as { input: string[] };
      const data = input.map((_, index) => ({ embedding: [1, 0], index }));
      return Promise.resolve(new Response(JSON.stringify({ data })));
    });
    try {
      for (const opts of [{}, { embed: undefined }]) {
        const memory = await openMemory({ db: join(dir, `${calls.length}.db`), ...opts });
        await memory.facts.add(
          { path: "peers/me.md", user: "me", content: "Has a dog", kind: "attribute" },
          { author: "user" },
        );
        await memory.tick();
        await memory.idle();
        calls.push(urls.length - calls.reduce((a, b) => a + b, 0));
      }
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls[0]).toBeGreaterThan(0);
    expect(calls[1]).toBe(0);
    expect(new Set(urls)).toEqual(new Set(["https://api.openai.com/v1/embeddings"]));
  });

  it("forgets a whole user only when the id is typed back", async () => {
    const memory = await openMemory({ db: join(dir, "m.db") });
    await memory.facts.add(
      { path: "peers/ana.md", user: "ana", content: "Has a dog named Rex", kind: "attribute" },
      {
        author: "user",
      },
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const forget = (values: { user: string; confirm?: string }) =>
      runCommand("forget", undefined, values, values.user, memory, "");
    expect(await forget({ user: "ana" })).toBe(1);
    expect(await forget({ user: "ana", confirm: "bo" })).toBe(1);
    expect(await memory.recall("dog", { user: "ana" })).toHaveLength(1);
    expect(await forget({ user: "ana", confirm: "ana" })).toBe(0);
    expect(await memory.recall("dog", { user: "ana" })).toEqual([]);
  });
});

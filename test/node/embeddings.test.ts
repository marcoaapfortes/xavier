import { describe, expect, it } from "vitest";
import {
  ollamaEmbedder,
  openaiEmbedder,
  voyageEmbedder,
  workersAiEmbedder,
} from "../../src/integrations/embeddings.js";
import { transformersEmbedder } from "../../src/integrations/transformers.js";

function fakeFetch(reply: (body: any) => unknown, status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    return new Response(JSON.stringify(reply(body)), { status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("embedding adapters", () => {
  it("openai: shortened vectors, in input order, with the key", async () => {
    const { f, calls } = fakeFetch((b) => ({
      data: b.input.map((_: string, i: number) => ({ index: i, embedding: [i, 1] })).reverse(),
    }));
    const e = openaiEmbedder({ apiKey: "sk-test", dims: 2, fetch: f, baseUrl: "http://local/v1/" });
    expect(e.id).toBe("openai:text-embedding-3-small:2");
    expect(await e.embed(["a", "b"], "document")).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(calls[0]).toMatchObject({
      url: "http://local/v1/embeddings",
      headers: { authorization: "Bearer sk-test" },
      body: { model: "text-embedding-3-small", input: ["a", "b"], dimensions: 2 },
    });
  });

  it("voyage: tells queries from documents", async () => {
    const { f, calls } = fakeFetch(() => ({ data: [{ index: 0, embedding: [1] }] }));
    const e = voyageEmbedder({ apiKey: "pa-test", dims: 1, fetch: f });
    await e.embed(["where is Rex"], "query");
    expect(calls[0]!.body).toMatchObject({ input_type: "query", output_dimension: 1, model: "voyage-3.5-lite" });
  });

  it("ollama: nomic's prefixes by default", async () => {
    const { f, calls } = fakeFetch((b) => ({ embeddings: b.input.map(() => [1, 2]) }));
    const e = ollamaEmbedder({ fetch: f, host: "http://127.0.0.1:11434" });
    expect(e).toMatchObject({ id: "ollama:nomic-embed-text:768", dims: 768 });
    await e.embed(["Rex"], "query");
    await e.embed(["Has a dog"], "document");
    expect(calls.map((c) => c.body.input[0])).toEqual(["search_query: Rex", "search_document: Has a dog"]);
    expect(calls[0]!.url).toBe("http://127.0.0.1:11434/api/embed");
  });

  it("reports the API's error", async () => {
    const { f } = fakeFetch(() => ({ error: "bad key" }), 401);
    await expect(openaiEmbedder({ apiKey: "x", fetch: f }).embed(["a"], "query")).rejects.toThrow(
      /OpenAI 401: .*bad key/,
    );
  });

  it("workers ai: the binding's data", async () => {
    const runs: unknown[] = [];
    const e = workersAiEmbedder({ run: async (model, input) => (runs.push({ model, input }), { data: [[0.5, 0.5]] }) });
    expect(e).toMatchObject({ id: "workers-ai:@cf/baai/bge-small-en-v1.5:384", dims: 384 });
    expect(await e.embed(["x"], "document")).toEqual([[0.5, 0.5]]);
    expect(workersAiEmbedder({ run: async () => ({}) }, { model: "@cf/baai/bge-m3" }).dims).toBe(1024);
  });

  it("transformers: loads the model once, with cls pooling for bge", async () => {
    const loads: string[] = [];
    const seen: unknown[] = [];
    const e = transformersEmbedder({
      load: async (model, opts) => {
        loads.push(`${model}:${opts.dtype}`);
        return async (texts, o) => (seen.push(o), { tolist: () => texts.map(() => [1, 0]) });
      },
    });
    expect(e.id).toBe("transformers:Xenova/bge-small-en-v1.5:cls:384");
    await e.embed(["a"], "query");
    await e.embed(["b", "c"], "document");
    expect(loads).toEqual(["Xenova/bge-small-en-v1.5:q8"]);
    expect(seen[0]).toEqual({ pooling: "cls", normalize: true });
    expect(transformersEmbedder({ model: "Xenova/multilingual-e5-small" }).id).toContain(":mean:");
  });
});

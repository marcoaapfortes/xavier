import { describe, expect, it } from "vitest";
import { anthropicModel } from "../../src/integrations/anthropic.js";
import { OPENROUTER, openaiModel } from "../../src/integrations/openai.js";

interface RecordedBody {
  temperature?: unknown;
  system?: { type: string; text: string; cache_control?: { type: string } }[] | string;
  tools?: { cache_control?: { type: string }; function?: { parameters?: unknown } }[];
}

function fakeFetch(reply: unknown, status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: RecordedBody }[] = [];
  const f = ((url: string, init: RequestInit) => {
    const rawBody = typeof init.body === "string" ? init.body : "";
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(rawBody) as RecordedBody,
    });
    return Promise.resolve(new Response(JSON.stringify(reply), { status }));
  }) as unknown as typeof fetch;
  return { f, calls };
}

const schema = { type: "object", properties: { ok: { type: "boolean" } } };

describe("model adapters", () => {
  it("openai: forced function call through a router, parsed", async () => {
    const { f, calls } = fakeFetch({
      choices: [
        { message: { content: null, tool_calls: [{ function: { name: "output", arguments: '{"ok":true}' } }] } },
      ],
    });
    const m = openaiModel("anthropic/claude-haiku-5.5", {
      baseUrl: OPENROUTER,
      apiKey: "or-test",
      fetch: f,
      headers: { "X-Title": "t" },
    });
    expect(await m.generate({ system: "sys", messages: [{ role: "user", content: "hi" }], schema })).toEqual({
      ok: true,
    });
    expect(calls[0]).toMatchObject({
      url: "https://openrouter.ai/api/v1/chat/completions",
      headers: { authorization: "Bearer or-test", "X-Title": "t" },
      body: {
        model: "anthropic/claude-haiku-5.5",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        tool_choice: { type: "function", function: { name: "output" } },
      },
    });
    expect(calls[0]?.body.tools?.[0]?.function?.parameters).toEqual(schema);
  });

  it("openai: plain text, and JSON in the text when no tool was called", async () => {
    const text = fakeFetch({ choices: [{ message: { content: "Hello" } }] });
    expect(await openaiModel("m", { apiKey: "k", fetch: text.f }).generate({ system: "", messages: [] })).toBe("Hello");
    expect(text.calls[0]?.body.tools).toBeUndefined();
    const json = fakeFetch({ choices: [{ message: { content: '{"ok":false}' } }] });
    expect(
      await openaiModel("m", { apiKey: "k", fetch: json.f }).generate({ system: "", messages: [], schema }),
    ).toEqual({ ok: false });
  });

  it("openai: says why a schema call returned nothing usable", async () => {
    const cut = fakeFetch({
      choices: [{ finish_reason: "length", message: { tool_calls: [{ function: { arguments: '{"ops": [' } }] } }],
    });
    await expect(
      openaiModel("m", { apiKey: "k", fetch: cut.f }).generate({ system: "", messages: [], schema }),
    ).rejects.toThrow(/finish_reason length/);
  });

  it("openai: reports HTTP errors and a router's upstream error", async () => {
    await expect(
      openaiModel("m", { apiKey: "k", fetch: fakeFetch({ error: "no" }, 401).f }).generate({
        system: "",
        messages: [],
      }),
    ).rejects.toThrow(/OpenAI 401/);
    await expect(
      openaiModel("m", { apiKey: "k", fetch: fakeFetch({ error: { message: "upstream down" } }).f }).generate({
        system: "",
        messages: [],
      }),
    ).rejects.toThrow(/upstream down/);
  });

  it("anthropic: schema tool call returns its input, caches system/tool, and reports usage", async () => {
    const { f, calls } = fakeFetch({
      content: [{ type: "tool_use", input: { ok: true } }],
      usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 },
    });
    const m = anthropicModel("claude-sonnet-5-5", { apiKey: "sk-test", fetch: f, baseUrl: "http://local/" });
    let usage: unknown;
    expect(
      await m.generate({
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        schema,
        onUsage: (u) => {
          usage = u;
        },
      }),
    ).toEqual({
      ok: true,
    });
    expect(calls[0]).toMatchObject({
      url: "http://local/v1/messages",
      headers: { "x-api-key": "sk-test" },
      body: { tool_choice: { type: "auto" } },
    });
    expect(calls[0]?.body.temperature).toBeUndefined();
    const sys = calls[0]?.body.system;
    expect(Array.isArray(sys) && sys[0]?.text.includes("sys")).toBe(true);
    expect(Array.isArray(sys) ? sys[0]?.cache_control : undefined).toEqual({ type: "ephemeral" });
    expect(calls[0]?.body.tools?.[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(usage).toEqual({ inputTokens: 450, outputTokens: 40, cacheReadTokens: 300, cacheWriteTokens: 50 });
  });

  it("anthropic: parses fenced JSON text when no tool_use block is returned", async () => {
    const { f } = fakeFetch({ content: [{ type: "text", text: '```json\n{"ok":false}\n```' }] });
    const m = anthropicModel("claude-sonnet-5-5", { apiKey: "sk-test", fetch: f });
    expect(await m.generate({ system: "sys", messages: [{ role: "user", content: "hi" }], schema })).toEqual({
      ok: false,
    });
  });
});

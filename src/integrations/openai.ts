import type { Model } from "../core/model.js";
import { createHttpModel } from "./http-model.js";

export const OPENROUTER = "https://openrouter.ai/api/v1";

export interface OpenAIOptions {
  /** Default: `OPENAI_API_KEY`. */
  apiKey?: string;
  /** Default: `OPENAI_BASE_URL`, then https://api.openai.com/v1. */
  baseUrl?: string;
  /** Extra headers, such as OpenRouter's `X-Title`. */
  headers?: Record<string, string>;
  maxTokens?: number;
  temperature?: number;
  fetch?: typeof fetch;
}

interface Completion {
  choices?: {
    finish_reason?: string;
    message?: { content?: string | null; tool_calls?: { function?: { arguments?: string } }[] };
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: unknown;
}

/**
 * With a schema, the output is a forced function call whose arguments are the JSON; the
 * caller still validates it (§3.5).
 */
export function openaiModel(model: string, opts: OpenAIOptions = {}): Model {
  return createHttpModel(opts, {
    provider: "OpenAI",
    model,
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrlEnv: "OPENAI_BASE_URL",
    defaultBaseUrl: "https://api.openai.com/v1",
    path: "/chat/completions",
    headers: (apiKey) => ({
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...opts.headers,
    }),
    buildBody: (base, req, nonSystemMessages) => {
      const body: Record<string, unknown> = {
        ...base,
        messages: [{ role: "system", content: req.system }, ...nonSystemMessages],
        ...(req.cacheKey ? { prompt_cache_key: req.cacheKey } : {}),
      };
      if (req.schema) {
        body.tools = [
          { type: "function", function: { name: "output", description: "Return the result.", parameters: req.schema } },
        ];
        body.tool_choice = { type: "function", function: { name: "output" } };
      }
      return body;
    },
    parseResponse: (raw, req) => {
      const data = raw as Completion;
      if (data.error) throw new Error(`OpenAI error: ${JSON.stringify(data.error).slice(0, 500)}`);
      if (data.usage) {
        const cached = data.usage.prompt_tokens_details?.cached_tokens ?? 0;
        req.onUsage?.({
          inputTokens: data.usage.prompt_tokens ?? 0,
          outputTokens: data.usage.completion_tokens ?? 0,
          ...(cached ? { cacheReadTokens: cached } : {}),
        });
      }
      const choice = data.choices?.[0];
      const text = choice?.message?.content ?? "";
      if (!req.schema) return text;
      const args = choice?.message?.tool_calls?.[0]?.function?.arguments;
      const out = parseJson(args) ?? parseJson(text);
      if (out === undefined) {
        throw new Error(
          `OpenAI: no JSON output (finish_reason ${choice?.finish_reason ?? "none"}): ${(args ?? text).slice(0, 300)}`,
        );
      }
      return out;
    },
  });
}

function parseJson(s: string | undefined | null): unknown {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

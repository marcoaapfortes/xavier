import type { Model } from "../core/model.js";
import { createHttpModel } from "./http-model.js";

export interface AnthropicOptions {
  /** Default: `ANTHROPIC_API_KEY`. */
  apiKey?: string;
  /** Default: `ANTHROPIC_BASE_URL`, then https://api.anthropic.com. */
  baseUrl?: string;
  maxTokens?: number;
  temperature?: number;
  /** Attach ephemeral prompt-cache breakpoints on system, tools, and repair prefixes. Default: true. */
  cache?: boolean;
  fetch?: typeof fetch;
}

interface AnthropicResponse {
  content: { type: string; text?: string; input?: unknown }[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

const EPHEMERAL = { type: "ephemeral" } as const;

/**
 * With a schema, exposes an `output` tool with `tool_choice: "auto"` (Claude 5.5 rejects
 * forced `tool` choice and `temperature`) and falls back to parsing JSON from text.
 */
export function anthropicModel(model: string, opts: AnthropicOptions = {}): Model {
  const cache = opts.cache ?? true;
  return createHttpModel(opts, {
    provider: "Anthropic",
    model,
    apiKeyEnv: "ANTHROPIC_API_KEY",
    baseUrlEnv: "ANTHROPIC_BASE_URL",
    defaultBaseUrl: "https://api.anthropic.com",
    path: "/v1/messages",
    headers: (apiKey) => ({
      "anthropic-version": "2023-06-01",
      ...(apiKey ? { "x-api-key": apiKey } : {}),
    }),
    buildBody: (base, req, messages) => {
      const { temperature, ...rest } = base;
      const systemText = req.schema ? `${req.system}\n\nCall the \`output\` tool with the JSON result.` : req.system;
      const formattedMessages =
        cache && messages.length > 1
          ? messages.map((m, i) =>
              i === 0 ? { role: m.role, content: [{ type: "text", text: m.content, cache_control: EPHEMERAL }] } : m,
            )
          : messages;
      const body: Record<string, unknown> = {
        ...rest,
        ...(opts.temperature === undefined ? {} : { temperature }),
        system: cache ? [{ type: "text", text: systemText, cache_control: EPHEMERAL }] : systemText,
        messages: formattedMessages,
      };
      if (req.schema) {
        body.tools = [
          {
            name: "output",
            description: "Return the result.",
            input_schema: req.schema,
            ...(cache ? { cache_control: EPHEMERAL } : {}),
          },
        ];
        body.tool_choice = { type: "auto" };
      }
      return body;
    },
    parseResponse: (raw, req) => {
      const data = raw as AnthropicResponse;
      if (data.usage) {
        const read = data.usage.cache_read_input_tokens ?? 0;
        const write = data.usage.cache_creation_input_tokens ?? 0;
        req.onUsage?.({
          inputTokens: (data.usage.input_tokens ?? 0) + read + write,
          outputTokens: data.usage.output_tokens ?? 0,
          ...(read ? { cacheReadTokens: read } : {}),
          ...(write ? { cacheWriteTokens: write } : {}),
        });
      }
      if (req.schema) {
        const input = data.content.find((c) => c.type === "tool_use")?.input;
        if (input !== undefined) return input;
        const text = data.content.map((c) => c.text ?? "").join("");
        return parseJson(text) ?? text;
      }
      return data.content.map((c) => c.text ?? "").join("");
    },
  });
}

function parseJson(s: string): unknown {
  const trimmed = s.trim();
  if (!trimmed) return undefined;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed)?.[1] ?? trimmed;
  try {
    return JSON.parse(fenced);
  } catch {
    return undefined;
  }
}

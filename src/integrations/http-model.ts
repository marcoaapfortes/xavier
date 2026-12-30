import type { Model, ModelMessage, ModelRequest } from "../core/model.js";

export function createHttpModel(
  opts: {
    apiKey?: string;
    baseUrl?: string;
    maxTokens?: number;
    temperature?: number;
    fetch?: typeof fetch;
  },
  config: {
    provider: string;
    model: string;
    apiKeyEnv: string;
    baseUrlEnv: string;
    defaultBaseUrl: string;
    path: string;
    headers: (apiKey: string | undefined) => Record<string, string>;
    buildBody: (
      base: { model: string; max_tokens: number; temperature: number },
      req: ModelRequest,
      nonSystemMessages: { role: ModelMessage["role"]; content: string }[],
    ) => Record<string, unknown>;
    parseResponse: (data: unknown, req: ModelRequest) => unknown;
  },
): Model {
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
  const apiKey = opts.apiKey ?? env[config.apiKeyEnv];
  const baseUrl = (opts.baseUrl ?? env[config.baseUrlEnv] ?? config.defaultBaseUrl).replace(/\/+$/, "");
  const call = opts.fetch ?? fetch;
  return {
    id: config.model,
    async generate(req) {
      const nonSystemMessages = req.messages
        .filter((m) => m.role !== "system")
        .map((m) => ({ role: m.role, content: m.content }));
      const body = config.buildBody(
        {
          model: config.model,
          max_tokens: req.maxTokens ?? opts.maxTokens ?? 4096,
          temperature: opts.temperature ?? 0,
        },
        req,
        nonSystemMessages,
      );
      const res = await call(`${baseUrl}${config.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...config.headers(apiKey) },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${config.provider} ${res.status}: ${(await res.text()).slice(0, 500)}`);
      const data: unknown = await res.json();
      return config.parseResponse(data, req);
    },
  };
}

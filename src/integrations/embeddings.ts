import type { EmbedPurpose, Embedder } from "../recall/embed.js";

interface FetchOptions {
  fetch?: typeof fetch;
}

/** Text added before a query or a document, for models trained with them (nomic, e5). */
export interface Prefixes {
  query?: string;
  document?: string;
}

const env = (): Record<string, string | undefined> =>
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

async function post(
  call: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  who: string,
): Promise<unknown> {
  const res = await call(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${who} ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return res.json();
}

function prefixed(texts: string[], purpose: EmbedPurpose, prefixes: Prefixes | undefined): string[] {
  const p = prefixes?.[purpose] ?? "";
  return p ? texts.map((t) => p + t) : texts;
}

function byIndex(data: unknown): number[][] {
  const rows = (data as { data?: { embedding: number[]; index?: number }[] }).data ?? [];
  return [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((r) => r.embedding);
}

export interface OpenAIEmbedderOptions extends FetchOptions {
  /** Default `text-embedding-3-small`. */
  model?: string;
  /** Default 512: the model shortens its vectors to this many dimensions. */
  dims?: number;
  /** Default `OPENAI_API_KEY`. */
  apiKey?: string;
  /** Any OpenAI-compatible server. Default `OPENAI_BASE_URL`, then https://api.openai.com/v1. */
  baseUrl?: string;
  prefixes?: Prefixes;
  minSimilarity?: number;
}

export function openaiEmbedder(opts: OpenAIEmbedderOptions = {}): Embedder {
  const model = opts.model ?? "text-embedding-3-small";
  const dims = opts.dims ?? 512;
  const apiKey = opts.apiKey ?? env().OPENAI_API_KEY;
  const baseUrl = (opts.baseUrl ?? env().OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const call = opts.fetch ?? fetch;
  return {
    id: `openai:${model}:${dims}`,
    dims,
    minSimilarity: opts.minSimilarity,
    async embed(texts, purpose) {
      const auth: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
      return byIndex(
        await post(
          call,
          `${baseUrl}/embeddings`,
          auth,
          { model, input: prefixed(texts, purpose, opts.prefixes), dimensions: dims },
          "OpenAI",
        ),
      );
    },
  };
}

export interface VoyageEmbedderOptions extends FetchOptions {
  /** Default `voyage-3.5-lite`. */
  model?: string;
  /** Default 512. */
  dims?: number;
  /** Default `VOYAGE_API_KEY`. */
  apiKey?: string;
  minSimilarity?: number;
}

/** Voyage embeds queries and documents differently, which helps search. */
export function voyageEmbedder(opts: VoyageEmbedderOptions = {}): Embedder {
  const model = opts.model ?? "voyage-3.5-lite";
  const dims = opts.dims ?? 512;
  const apiKey = opts.apiKey ?? env().VOYAGE_API_KEY;
  const call = opts.fetch ?? fetch;
  return {
    id: `voyage:${model}:${dims}`,
    dims,
    minSimilarity: opts.minSimilarity,
    async embed(texts, purpose) {
      const auth: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
      const body = { model, input: texts, input_type: purpose, output_dimension: dims };
      return byIndex(await post(call, "https://api.voyageai.com/v1/embeddings", auth, body, "Voyage"));
    },
  };
}

export interface OllamaEmbedderOptions extends FetchOptions {
  /** Default `nomic-embed-text`, with its `search_query: ` and `search_document: ` prefixes. */
  model?: string;
  /** Default 768 (nomic-embed-text). */
  dims?: number;
  /** Default `OLLAMA_HOST`, then http://127.0.0.1:11434. */
  host?: string;
  prefixes?: Prefixes;
  minSimilarity?: number;
}

export function ollamaEmbedder(opts: OllamaEmbedderOptions = {}): Embedder {
  const model = opts.model ?? "nomic-embed-text";
  const dims = opts.dims ?? 768;
  const host = (opts.host ?? env().OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
  const prefixes =
    opts.prefixes ??
    (model.startsWith("nomic-embed") ? { query: "search_query: ", document: "search_document: " } : undefined);
  const call = opts.fetch ?? fetch;
  return {
    id: `ollama:${model}:${dims}`,
    dims,
    minSimilarity: opts.minSimilarity,
    async embed(texts, purpose) {
      const data = await post(
        call,
        `${host}/api/embed`,
        {},
        { model, input: prefixed(texts, purpose, prefixes) },
        "Ollama",
      );
      return (data as { embeddings: number[][] }).embeddings;
    },
  };
}

interface WorkersAi {
  run(model: string, input: { text: string[] }): Promise<unknown>;
}

export interface WorkersAiEmbedderOptions {
  /** Default `@cf/baai/bge-small-en-v1.5`; `@cf/baai/bge-m3` (1024) for several languages. */
  model?: string;
  /** Default 384. */
  dims?: number;
  prefixes?: Prefixes;
  minSimilarity?: number;
}

export function workersAiEmbedder(ai: WorkersAi, opts: WorkersAiEmbedderOptions = {}): Embedder {
  const model = opts.model ?? "@cf/baai/bge-small-en-v1.5";
  const dims =
    opts.dims ??
    (model.endsWith("bge-m3") || model.includes("bge-large") ? 1024 : model.includes("bge-base") ? 768 : 384);
  return {
    id: `workers-ai:${model}:${dims}`,
    dims,
    minSimilarity: opts.minSimilarity,
    async embed(texts, purpose) {
      const out = (await ai.run(model, { text: prefixed(texts, purpose, opts.prefixes) })) as { data: number[][] };
      return out.data;
    },
  };
}

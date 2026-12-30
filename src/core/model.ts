/**
 * The provider-agnostic model interface (§8). One function per role; adapters for the
 * AI SDK, Anthropic and OpenAI map onto it. `schema` is a JSON Schema the output must match.
 */
export interface ModelMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ModelRequest {
  system: string;
  messages: ModelMessage[];
  schema?: unknown;
  /** Optional cache key for providers that route prefix caches by key. */
  cacheKey?: string;
  /** Optional per-call output token cap. */
  maxTokens?: number;
  /** Optional callback for adapters to report real provider token usage. */
  onUsage?: (usage: ModelUsage) => void;
}

export interface Model {
  id?: string;
  generate(req: ModelRequest): Promise<unknown>;
}

/** A scripted step: a value to return, an `Error` to throw, or `(req: ModelRequest) => unknown`. */
export type MockStep = unknown;

export interface MockModel extends Model {
  /** Every request received, in order. */
  readonly calls: ModelRequest[];
  /** Scripted steps not yet used. */
  remaining(): number;
}

/**
 * A scripted model for tests. Each call consumes the next step: a value is returned as
 * the output, an `Error` is thrown, and a function is called with the request.
 * Running out of steps throws, so a test notices an unexpected extra call.
 */
export function mockModel(script: MockStep[] | ((req: ModelRequest, call: number) => unknown)): MockModel {
  const calls: ModelRequest[] = [];
  let next = 0;
  return {
    id: "mock",
    calls,
    remaining: () => (typeof script === "function" ? Infinity : script.length - next),
    generate(req) {
      try {
        calls.push(req);
        if (typeof script === "function") return Promise.resolve(script(req, calls.length - 1));
        if (next >= script.length)
          return Promise.reject(new Error(`mockModel: no scripted response left for call ${calls.length}`));
        const step = script[next++];
        if (step instanceof Error) return Promise.reject(step);
        if (typeof step === "function") return Promise.resolve((step as (r: ModelRequest) => unknown)(req));
        return Promise.resolve(structuredClone(step));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
}

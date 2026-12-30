import {
  gateway,
  generateText,
  jsonSchema,
  tool,
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
  type ToolSet,
} from "ai";
import type { Memory } from "../core/memory.js";
import type { Model } from "../core/model.js";
import type { MemoryTool, Scope } from "../agent/tools.js";
import { CACHE, gateForget, promptMemory, type PromptOptions } from "./prompt.js";

export interface AiSdkOptions extends Omit<PromptOptions, "user"> {
  /** The user this conversation is with. Default: "me", for an app with one user. */
  user?: string;
  /** Default: "lead". */
  agentId?: string;
  /** Default: "write", for an agent talking directly to the user (§3.6). */
  scope?: Scope;
  /**
   * Whether the model gets the memory tools. When false, the instructions mention none and the
   * model answers from the memory block. Default: true for `xavierMiddleware`, false for `xavier`.
   */
  tools?: boolean;
}

export interface AiSdkMemory {
  middleware: LanguageModelMiddleware;
  tools: ToolSet;
}

type StreamResult = Awaited<ReturnType<Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0]["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

/** Memory as AI SDK middleware plus tools, for apps that build their own `wrapLanguageModel` call. */
export function xavierMiddleware(memory: Memory, opts: AiSdkOptions = {}): AiSdkMemory {
  const middleware = memoryMiddleware(memory, opts);
  if (opts.tools === false) return { middleware, tools: {} };
  const agent = memory.forAgent({
    agentId: opts.agentId ?? "lead",
    user: opts.user ?? ME,
    scope: opts.scope ?? "write",
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  });
  return { middleware, tools: toAiSdkTools(agent.tools) };
}

/**
 * A model with memory built in: instructions, prompt caching, logging and forgotten-message
 * redaction, with nothing else to wire. Facts are saved in the background: by the memory's
 * own `models.reviewer` and `models.gardener`, or by `model` itself where it has none. To
 * let the model act on memory during the chat too, set `tools: true` and pass
 * `xavierMiddleware(...).tools` to the call.
 */
export function xavier(model: LanguageModel, memory: Memory, opts: AiSdkOptions = {}): LanguageModel {
  const resolved =
    typeof model === "string" ? (globalThis.AI_SDK_DEFAULT_PROVIDER ?? gateway).languageModel(model) : model;
  memory.useModel(aiSdkModel(resolved));
  return wrapLanguageModel({
    model: resolved,
    middleware: memoryMiddleware(memory, { ...opts, tools: opts.tools ?? false }),
  });
}

const ME = "me";

function memoryMiddleware(memory: Memory, opts: AiSdkOptions): LanguageModelMiddleware {
  const turn = promptMemory(memory, { ...opts, user: opts.user ?? ME });
  return {
    async transformParams({ params }) {
      const tools = params.tools && gateForget(params.tools, params.prompt);
      return { ...params, prompt: await turn.before(params.prompt), ...(tools ? { tools } : {}) };
    },

    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      await turn.after(result.content.map((c) => (c.type === "text" ? c.text : "")).join(""));
      return result;
    },

    async wrapStream({ doStream }) {
      const { stream, ...rest } = await doStream();
      let text = "";
      const tap = new TransformStream<StreamPart, StreamPart>({
        transform(part, controller) {
          if (part.type === "text-delta") text += part.delta;
          controller.enqueue(part);
        },
        flush: () => turn.after(text),
      });
      return { stream: stream.pipeThrough(tap), ...rest };
    },
  };
}

/** Memory tools as AI SDK tools, for apps that build their own middleware. */
export function toAiSdkTools(tools: MemoryTool[]): ToolSet {
  const set: ToolSet = {};
  for (const t of tools) {
    set[t.name] = tool({
      description: t.description,
      inputSchema: jsonSchema<Record<string, unknown>>(t.parameters),
      execute: (args: Record<string, unknown>) => t.execute(args),
    });
  }
  return set;
}

/**
 * A Xavier `Model` backed by an AI SDK model. With a schema, the model is asked for JSON
 * and the reply is parsed; a reply that does not parse is returned as text, so the
 * caller's validation reports it and asks once for a repair (§3.5).
 */
export function aiSdkModel(model: LanguageModel, opts: { maxOutputTokens?: number; temperature?: number } = {}): Model {
  return {
    id: typeof model === "string" ? model : model.modelId,
    async generate(req) {
      const instructions = req.schema
        ? `${req.system}\n\nReply with JSON only, no prose and no code fence, matching this JSON Schema:\n${JSON.stringify(req.schema)}`
        : req.system;
      const { text, usage } = await generateText({
        model,
        instructions,
        messages: req.messages.map((m) => ({ role: m.role, content: m.content }) as const),
        maxOutputTokens: req.maxTokens ?? opts.maxOutputTokens ?? 4096,
        temperature: opts.temperature,
        providerOptions: CACHE,
      });
      if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
        const cached = usage.inputTokenDetails.cacheReadTokens ?? 0;
        const write = usage.inputTokenDetails.cacheWriteTokens ?? 0;
        req.onUsage?.({
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          ...(cached ? { cacheReadTokens: cached } : {}),
          ...(write ? { cacheWriteTokens: write } : {}),
        });
      }
      if (!req.schema) return text;
      const body = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text;
      try {
        return JSON.parse(body.trim()) as unknown;
      } catch {
        return text;
      }
    },
  };
}

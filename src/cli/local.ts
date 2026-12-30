import { createMemory, type Memory, type MemoryOptions } from "../core/memory.js";
import type { Model } from "../core/model.js";
import { anthropicModel } from "../integrations/anthropic.js";
import { OPENROUTER, openaiModel } from "../integrations/openai.js";
import { speakThrough } from "../integrations/personal.js";
import type { Embedder } from "../recall/embed.js";
import type { SqlDriver } from "../storage/driver.js";
import { defaultDatabase, openDatabase } from "./database.js";

const POLL_MS = 30_000;
const HOUR_MS = 3_600_000;
const REMINDERS =
  'Reminders work in this app, whatever is said above about scheduling. When the user asks for one, promise it with its exact date and time ("I\'ll remind you at 14:05"): the promise is saved from your reply and sent to them then. If the time is unclear, ask.';

export interface LocalOptions extends Partial<Omit<MemoryOptions, "db">> {
  /**
   * Where memory lives: a SQLite file, created when missing, a Turso (`libsql://`) or
   * Postgres (`postgres://`) URL, or a driver. Default: `$XAVIER_DB`, then `~/.xavier/memory.db`.
   */
  db?: string | SqlDriver;
  /** Runs everything in the background. Default: `modelFromEnv()`. `models` overrides it per role. */
  model?: Model;
  /**
   * Called when Xavier has something to say unasked: a reminder, a follow-up, a habit that
   * lapsed. Send it on your channel. Each turn is then saved right away (`capture:
   * "post-turn"`, one small call), so "remind me in five minutes" works.
   */
  onNotification?: (text: string) => void | Promise<void>;
}

/**
 * Memory ready to use, on this machine or a server: it opens the database, picks the model and an
 * embedder from the environment (`modelFromEnv()`, `embedderFromEnv()`; pass `embed` to choose),
 * uses the machine's timezone and personal attention, and keeps a timer for reviews and reminders.
 * The timer does not keep the process alive. Every `createMemory` option can be overridden.
 */
export async function openMemory(options: LocalOptions = {}): Promise<Memory> {
  const { db = defaultDatabase(), model = modelFromEnv(), onNotification: onMessage, ...rest } = options;
  if (onMessage && !model) throw new Error(`onMessage needs a model to write the message: ${MODEL_HELP}`);
  const embed = "embed" in options ? undefined : await embedderFromEnv();
  const memory = createMemory({
    attention: "personal",
    ...(embed ? { embed } : {}),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    onError: (err) => console.error(err instanceof Error ? err.message : err),
    ...(onMessage ? { capture: "post-turn", skills: { lead: { extend: REMINDERS } } } : {}),
    ...rest,
    ...(model && (onMessage ?? rest.capture === "post-turn") ? { models: { postTurn: model, ...rest.models } } : {}),
    db: typeof db === "string" ? await openDatabase(db) : db,
  });
  if (model) memory.useModel(model);
  if (rest.autoMigrate !== false) await memory.migrate();
  if (onMessage && model) speakThrough(memory, model, onMessage);
  keepTicking(memory);
  return memory;
}

export const MODEL_HELP =
  "set ANTHROPIC_API_KEY or OPENROUTER_API_KEY, or XAVIER_MODEL with OPENAI_API_KEY or OPENAI_BASE_URL";

/**
 * The model the environment has a key for, `$XAVIER_MODEL` or Claude Haiku. With
 * `OPENAI_BASE_URL` it can be a local one, such as Ollama's http://localhost:11434/v1.
 */
export function modelFromEnv(env: Record<string, string | undefined> = process.env): Model | undefined {
  const name = env.XAVIER_MODEL;
  if (env.OPENROUTER_API_KEY) {
    return openaiModel(name ?? "anthropic/claude-haiku-5.5", { baseUrl: OPENROUTER, apiKey: env.OPENROUTER_API_KEY });
  }
  if (env.ANTHROPIC_API_KEY) return anthropicModel(name ?? "claude-haiku-5-5", { apiKey: env.ANTHROPIC_API_KEY });
  if (name && (env.OPENAI_API_KEY ?? env.OPENAI_BASE_URL)) {
    return openaiModel(name, { apiKey: env.OPENAI_API_KEY, baseUrl: env.OPENAI_BASE_URL });
  }
  return undefined;
}

const GATEWAY = "https://ai-gateway.vercel.sh/v1";
const HOSTED = "openai/text-embedding-3-small";

/**
 * Meaning-based search from what the environment has: `$XAVIER_EMBED` (transformers, ollama,
 * openai, voyage, or off), else the first key among `VOYAGE_API_KEY`, `AI_GATEWAY_API_KEY`
 * (Vercel), `OPENROUTER_API_KEY` and `OPENAI_API_KEY`, else bge-small in-process when
 * `@huggingface/transformers` is installed. Without any of them, search is by words alone.
 * `$XAVIER_EMBED_MODEL` picks the model and `$XAVIER_EMBED_DIMS` its vector size, when it isn't the default.
 */
export async function embedderFromEnv(
  env: Record<string, string | undefined> = process.env,
  canLoad: (pkg: string) => boolean = resolves,
): Promise<Embedder | undefined> {
  const name = env.XAVIER_EMBED;
  const model = env.XAVIER_EMBED_MODEL;
  const dims = env.XAVIER_EMBED_DIMS ? Number(env.XAVIER_EMBED_DIMS) : undefined;
  if (dims !== undefined && !(Number.isInteger(dims) && dims > 0)) {
    throw new Error(`XAVIER_EMBED_DIMS is a positive whole number, not ${env.XAVIER_EMBED_DIMS ?? ""}`);
  }
  const m = { ...(model ? { model } : {}), ...(dims ? { dims } : {}) };
  const hosted = await import("../integrations/embeddings.js");
  const local = async () => (await import("../integrations/transformers.js")).transformersEmbedder(m);
  switch (name) {
    case "off":
      return undefined;
    case "transformers":
      return local();
    case "ollama":
      return hosted.ollamaEmbedder(m);
    case "openai":
      return hosted.openaiEmbedder(m);
    case "voyage":
      return hosted.voyageEmbedder(m);
    case undefined:
    case "":
      break;
    default:
      throw new Error(`XAVIER_EMBED is one of transformers, ollama, openai, voyage or off, not ${name}`);
  }
  if (env.VOYAGE_API_KEY) return hosted.voyageEmbedder({ apiKey: env.VOYAGE_API_KEY, ...m });
  if (env.AI_GATEWAY_API_KEY) {
    return hosted.openaiEmbedder({ baseUrl: GATEWAY, apiKey: env.AI_GATEWAY_API_KEY, model: HOSTED, ...m });
  }
  if (env.OPENROUTER_API_KEY) {
    return hosted.openaiEmbedder({ baseUrl: OPENROUTER, apiKey: env.OPENROUTER_API_KEY, model: HOSTED, ...m });
  }
  if (env.OPENAI_API_KEY && !env.OPENAI_BASE_URL) return hosted.openaiEmbedder({ apiKey: env.OPENAI_API_KEY, ...m });
  return canLoad("@huggingface/transformers") ? local() : undefined;
}

function resolves(pkg: string): boolean {
  try {
    import.meta.resolve(pkg);
    return true;
  } catch {
    return false;
  }
}

function keepTicking(memory: Memory): void {
  let last = Date.now();
  let busy = false;
  const poll = async () => {
    if (busy) return;
    busy = true;
    try {
      const next = await memory.next();
      const now = Date.now();
      if ((next && next.getTime() <= now) || now - last >= HOUR_MS) {
        last = now;
        await memory.tick();
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
    } finally {
      busy = false;
    }
  };
  setInterval(() => void poll(), POLL_MS).unref();
}

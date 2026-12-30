import type { Memory } from "../core/memory.js";
import type { InstructionParts } from "../recall/instructions.js";
import { FORGOTTEN } from "../storage/forget.js";

interface PromptMessage {
  role: string;
  content: string | readonly { type: string }[];
}

export interface PromptOptions {
  /** The user this conversation is with. */
  user: string;
  /** The app's conversation id. Without one, Xavier uses the subject's current 4-hour window. */
  sessionId?: string | undefined;
  /** Log user and assistant messages, so facts are saved from them. Default: true. */
  log?: boolean | undefined;
  /**
   * Mark the lead skill as a prompt-cache breakpoint (Anthropic `cacheControl`; other
   * providers ignore it). With the tools before it, it is the same on every turn. Default: true.
   */
  cache?: boolean | undefined;
  /** Whether the model gets the memory tools. When false, the instructions mention none. */
  tools?: boolean | undefined;
}

export const CACHE = { anthropic: { cacheControl: { type: "ephemeral" } } };

/**
 * Memory around a model call, for any framework that lets a plugin see the prompt: `before`
 * adds what Xavier knows and hides what was forgotten, `after` saves the reply. A prompt
 * that is sent again in a tool loop is logged once.
 */
export function promptMemory(memory: Memory, opts: PromptOptions) {
  let sessionId = opts.sessionId ?? null;
  let turn: { key: string; parts: Promise<InstructionParts> } | null = null;

  const log = async (role: "user" | "assistant", content: string) => {
    if (opts.log === false || !content.trim()) return;
    const logged = await memory.sessions.log(sessionId, { role, content, user: opts.user });
    sessionId = logged.sessionId;
  };

  const start = async (text: string, forgotten: boolean) => {
    if (!forgotten) await log("user", text);
    return memory.promptParts({ user: opts.user, message: forgotten ? "" : text, tools: opts.tools });
  };

  return {
    async before<M extends PromptMessage>(original: readonly M[]): Promise<M[]> {
      const users = original.filter((m) => m.role === "user");
      const last = users.at(-1);
      const text = last ? messageText(last) : "";
      const key = `${users.length}:${text}`;
      const prompt = await hideForgotten(memory, opts.user, original);
      if (turn?.key !== key) {
        const shown = last && prompt[original.indexOf(last)];
        const parts = start(text, !!shown && messageText(shown) !== text);
        const current = { key, parts };
        turn = current;
        parts.catch(() => {
          if (turn === current) turn = null;
        });
      }
      const { skill, stable, ephemeral } = await turn.parts;
      const system = (content: string, cached: boolean) =>
        ({ role: "system", content, ...(cached ? { providerOptions: CACHE } : {}) }) as unknown as M;
      const lead = prompt.findIndex((m) => m.role !== "system");
      const split = lead === -1 ? prompt.length : lead;
      const rest = prompt.slice(split);
      if (ephemeral) {
        const lastUser = rest.map((m) => m.role).lastIndexOf("user");
        const at = lastUser === -1 ? rest.length : lastUser;
        rest.splice(at, 0, system(`<memory_turn>\n${ephemeral}</memory_turn>`, false));
      }
      const cache = opts.cache ?? true;
      return [system(skill, cache), ...prompt.slice(0, split), system(stable, cache), ...rest];
    },
    after: (text: string) => log("assistant", text),
  };
}

async function hideForgotten<M extends PromptMessage>(
  memory: Memory,
  subject: string,
  prompt: readonly M[],
): Promise<M[]> {
  const texts: string[] = [];
  const at: { msg: number; part: number | null }[] = [];
  prompt.forEach((m, i) => {
    if (m.role !== "user" && m.role !== "assistant") return;
    texts.push(messageText(m));
    at.push({ msg: i, part: null });
    if (typeof m.content === "string") return;
    m.content.forEach((p, j) => {
      if (p.type !== "text") return;
      texts.push(partText(p));
      at.push({ msg: i, part: j });
    });
  });
  if (texts.length === 0) return [...prompt];
  const flags = await memory.sessions.forgotten(subject, texts);
  const whole = new Set<number>();
  const parts = new Map<number, Set<number>>();
  flags.forEach((hit, k) => {
    const loc = at[k];
    if (!hit || !loc) return;
    const { msg, part } = loc;
    if (part === null) whole.add(msg);
    else parts.set(msg, (parts.get(msg) ?? new Set()).add(part));
  });
  return prompt.map((m, i) => {
    if (!whole.has(i) && !parts.has(i)) return m;
    if (typeof m.content === "string") return { ...m, content: FORGOTTEN };
    let replaced = false;
    const content = m.content.flatMap((p, j) => {
      if (p.type !== "text" || !(whole.has(i) || parts.get(i)?.has(j))) return [p];
      if (whole.has(i) && replaced) return [];
      replaced = true;
      return [{ ...p, text: FORGOTTEN }];
    });
    return { ...m, content };
  });
}

const FORGET = /\b(forget|delete|erase|remove|wipe|unlearn|stop remembering|don'?t remember)\b/i;

/**
 * Leaves `memory_forget` out unless the user's latest message asks to forget something, so a
 * tool that deletes for good is never on offer by default or to text the model only read.
 * shortcut: English words only; add the user's languages when an app needs them.
 */
export function gateForget<T extends { name?: string; id?: string }>(
  tools: readonly T[],
  messages: readonly { role: string; content: unknown }[],
): T[] {
  const last = messages.filter((m) => m.role === "user").at(-1);
  if (last && FORGET.test(messageText(last))) return [...tools];
  return tools.filter((t) => (t.name ?? t.id) !== "memory_forget");
}

/** The text of a message, without its files, reasoning or tool calls. */
export function messageText({ content }: { content: unknown }): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as { type: string }[]).map((p) => (p.type === "text" ? partText(p) : "")).join("");
}

function partText(part: { type: string; text?: unknown }): string {
  return typeof part.text === "string" ? part.text : "";
}

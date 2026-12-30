import { DuplicateError, NotFoundError, ValidationError, XavierError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { defaultSessionId, resolveDate } from "../core/time.js";
import type { Actor, Cues, Entry, Kind } from "../core/types.js";
import { str } from "../pipeline/shared.js";
import { subjectTimezone } from "../recall/recall.js";
import type { ForgetResult } from "../storage/forget.js";
import type { Sessions } from "./sessions.js";

export { str } from "../pipeline/shared.js";

/** JSON Schema for a tool's arguments. */
export type JsonSchema = Record<string, unknown>;

export interface MemoryTool {
  name: string;
  description: string;
  parameters: JsonSchema;
  /** Returns text for the model. Invalid input comes back as text too, so the model can fix it. */
  execute(args: unknown): Promise<string>;
}

export type Scope = "write" | "propose" | "read";
export const SCOPES: readonly Scope[] = ["write", "propose", "read"];

export interface ToolBinding {
  user: string;
  agentId?: string | null;
  /** The conversation the tools serve; links writes to the message that caused them (§4.5). */
  sessionId?: string | null;
  /** Keep `memory_write` under `capture: "post-turn"`, for a host that logs no transcript to capture from. */
  includeWrite?: boolean;
}

export interface ToolDeps {
  rt: Runtime;
  sessions: Sessions;
  /** Resolves once the schema is in place: tools reach the database without going through `Memory`. */
  ready(): Promise<void>;
  /** `memory.forget(id)`, so `onForget` listeners run for tool-initiated forgets too (§6.3). */
  forget(entryId: string): Promise<ForgetResult>;
  /** `memory.remember`, bound to the tool's subject. A note is not an entry. */
  note(
    text: string,
    subject: string,
    actor: Actor,
    sessionId?: string | null,
    cues?: Cues | null,
  ): Promise<{ id: string }>;
  /** §3.9.2: a question the agent could not resolve, offered back once as an aside. Not an entry either. */
  thread(text: string, subject: string, actor: Actor, sessionId?: string | null): Promise<{ id: string }>;
}

/** What `memory_write` accepts. Watches have their own tool; routines and insights are not the lead's to write. */
export const LEAD_KINDS = [
  "identity",
  "attribute",
  "relationship",
  "instruction",
  "preference",
  "state",
  "commitment",
  "goal",
  "episode",
] as const satisfies readonly Kind[];

export const SLUG = /^[a-z0-9][a-z0-9._-]*$/;

export class ToolContext {
  readonly actor: Actor;

  constructor(
    readonly deps: ToolDeps,
    readonly b: ToolBinding,
  ) {
    this.actor = { author: "lead", agentId: b.agentId ?? null };
  }

  get rt(): Runtime {
    return this.deps.rt;
  }

  get agent(): string {
    const id = this.b.agentId;
    if (!id || !SLUG.test(id)) {
      throw new ValidationError([
        `agentId ${JSON.stringify(id ?? null)} cannot name a relationship file; use a lowercase slug`,
      ]);
    }
    return id;
  }

  async visible(id: string): Promise<Entry> {
    const e = await this.rt.store.get(id);
    if (!e || (e.user !== null && e.user !== this.b.user)) throw new NotFoundError(`memory ${id}`);
    return e;
  }

  async own(id: string): Promise<Entry> {
    const e = await this.rt.store.get(id);
    if (e?.user !== this.b.user) throw new NotFoundError(`memory ${id}`);
    if (e.status !== "active")
      throw new ValidationError([`[${id}] is ${e.status}; only active memories can be changed`]);
    return e;
  }

  async origin(): Promise<string[]> {
    const sessionId = this.b.sessionId?.length ? this.b.sessionId : defaultSessionId(this.b.user, this.rt.ctx.now());
    const { user } = await this.deps.sessions.lastExchange(sessionId);
    return user ? [user.id] : [];
  }

  tz(): Promise<string> {
    return subjectTimezone(this.rt.ctx, this.b.user);
  }
}

export function tool(
  name: string,
  description: string,
  properties: Record<string, JsonSchema>,
  required: string[],
  run: (args: Record<string, unknown>) => Promise<string>,
): MemoryTool {
  return {
    name,
    description,
    parameters: { type: "object", properties, required, additionalProperties: false },
    async execute(args) {
      try {
        if (typeof args !== "object" || args === null || Array.isArray(args))
          throw new ValidationError(["arguments must be an object"]);
        return await run(args as Record<string, unknown>);
      } catch (err) {
        return toolError(err);
      }
    },
  };
}

function toolError(err: unknown): string {
  if (err instanceof DuplicateError) return `Already saved as [${err.existingId}]. Nothing new was written.`;
  if (err instanceof ValidationError) return `Not saved: ${err.issues.join("; ")}.`;
  if (err instanceof XavierError) {
    if (err.code === "forbidden")
      return `Not allowed: ${err.message}. If the fact changed, save the new fact with memory_write.`;
    if (err.code === "conflict")
      return "That memory changed meanwhile. Search again and retry with the current version.";
    return `${err.message}.`;
  }
  throw err;
}

export function flag(a: Record<string, unknown>, key: string): boolean {
  const v = a[key];
  if (v === undefined || v === false) return false;
  if (v === true) return true;
  throw new ValidationError([`${key} must be true or false`]);
}

export function oneOf<T extends string>(a: Record<string, unknown>, key: string, values: readonly T[]): T | undefined {
  const v = str(a, key);
  if (v === undefined) return undefined;
  if (!values.includes(v as T)) throw new ValidationError([`${key} must be one of: ${values.join(", ")}`]);
  return v as T;
}

export function date(a: Record<string, unknown>, key: string, tz: string, resolve = resolveDate): string | undefined {
  const v = str(a, key);
  if (v === undefined) return undefined;
  const iso = resolve(v, tz);
  if (!iso) throw new ValidationError([`${key} is not a date; use YYYY-MM-DD`]);
  return iso;
}

export function cueArg(a: Record<string, unknown>): Cues | undefined {
  const v = a.cues;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v))
    throw new ValidationError(['cues is an object of word lists, like { people: ["john"] }']);
  return v;
}

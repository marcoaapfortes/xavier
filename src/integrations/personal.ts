import type { Notification } from "../proactive/gate.js";
import { ValidationError } from "../core/errors.js";
import type { Memory } from "../core/memory.js";
import type { Model } from "../core/model.js";
import { PROACTIVE_MODES, type Proactive } from "../core/runtime.js";
import type { Scope } from "../agent/tools.js";
import { WAKE_RESULT_SCHEMA, type TaskDueHandler, type DueTask, type TaskResult } from "../proactive/wakeups.js";

const TICKING_COMMANDS = ["mcp", "mirror", "serve"] as const;

/** What a connected MCP client receives. A notification, not a request: there is nothing to answer. */
export const NUDGE_METHOD = "notifications/xavier/nudge";

const BRIEF_NOTE = "Brief for you, the agent. This is not a message for the user.";
const NUDGE_ENVELOPE = `${BRIEF_NOTE}\nA background check is due. Use your tools. Tell the user only if it matters, in your own words.`;
const MAX_BRIEF = 2000;
const MAX_SUMMARY = 300;

export interface Nudge {
  jsonrpc: "2.0";
  method: typeof NUDGE_METHOD;
  params: {
    notificationId: string;
    user: string;
    jobId: string | null;
    kind: string;
    summary: string | null;
    /** For the agent. Not the sentence the person should hear. */
    brief: string;
  };
}

export interface PersonalAgent {
  readonly connected: boolean;
  /** A client session is open. Pending briefs go out, and later ones follow. */
  connect(): Promise<void>;
  /** The session ended. Later briefs wait for the next one. */
  disconnect(): void;
  /** Drops the wake and notify handlers. */
  stop(): void;
  /** Called for each brief that is delivered while connected. */
  subscribe(listener: (nudge: Nudge) => void): () => void;
}

/**
 * Host options for one CLI command. Ticking commands opt into personal attention.
 * A proactive mode the caller already set (`--proactive`, `$XAVIER_PROACTIVE`) is kept;
 * otherwise personal attention raises it to implicit.
 */
export function memoryOptionsForCommand(
  command: string,
  proactive: string | undefined,
): { attention?: "personal"; proactive?: Proactive } {
  if (!(TICKING_COMMANDS as readonly string[]).includes(command)) return {};
  const set = proactive?.trim();
  if (!set) return { attention: "personal" };
  if (!PROACTIVE_MODES.includes(set as Proactive)) {
    throw new Error(`--proactive is one of ${PROACTIVE_MODES.join(", ")}`);
  }
  return { attention: "personal", proactive: set as Proactive };
}

/**
 * The brief `onWake` returns. The wake prompt already holds the job, the rules and the
 * facts; the JSON-result line is for a headless wake model, so it is left off. The host's
 * agent, or the MCP client, decides what, if anything, to say.
 */
export function agentBrief(req: DueTask): string {
  const body = req.prompt.replace(/\nReturn JSON:[\s\S]*$/, "").trim();
  const text = `${NUDGE_ENVELOPE}\n\n${body}`;
  return text.length <= MAX_BRIEF ? text : `${text.slice(0, MAX_BRIEF - 1)}…`;
}

/** What `attachHost` hands the process that talks to the person. Not a sentence to send. */
export interface HostBrief {
  notificationId: string;
  user: string;
  jobId: string | null;
  kind: string;
  summary: string | null;
  /** For the host's agent. Not the sentence the person should hear. */
  brief: string;
  deliverTo: string | null;
}

export interface PersonalHost {
  /** Drops the wake and notify handlers. A brief still pending stays pending. */
  stop(): void;
}

/**
 * For a host that speaks on its own channel. Registers the brief as the wake result and
 * passes each one to `onBrief` with `spoken: false`, so nothing is logged as the assistant.
 * Open the memory with `attention: "personal"` for implicit checks and asides; this does
 * not turn those on. A throw from `onBrief` leaves the row pending. Briefs already pending
 * (a mirror tick, a restart) are delivered before this resolves. Replaces any `onWake` or
 * `onNotify` already registered, including the MCP one.
 */
export async function attachHost(
  memory: Memory,
  onBrief: (brief: HostBrief) => void | Promise<void>,
): Promise<PersonalHost> {
  if (typeof onBrief !== "function") throw new ValidationError(["attachHost needs an onBrief callback"]);
  const stopWake = memory.onTaskDue(wakeAsBrief);
  const stopNotify = memory.onNotification(async (n) => {
    await onBrief(toHostBrief(n));
    return { spoken: false };
  });
  await memory.notifications.deliver();
  return {
    stop() {
      stopWake();
      stopNotify();
    },
  };
}

const PHRASE =
  "You are the user's personal assistant. Turn this note about a habit of theirs into one short, friendly message to them, in the language the note uses. Ask rather than assume. Reply with the message only.";

/**
 * Runs each wake check on `model` alone. `context` is added to the prompt: what the checks
 * found, when the host did any.
 */
export function wakeWithModel(
  model: Model,
  context = (): string =>
    "You have no tools in this run. You know the time and what memory says, and nothing newer: if the job needs more than that, return no_change. A reminder needs nothing more: its message is the reminder. The message goes to the person word for word, so say only what a friend would, never anything about the job, its status or stopping it.",
): TaskDueHandler {
  return async (req) => {
    const out = await model.generate({
      system: req.skill,
      messages: [{ role: "user", content: `${req.prompt}\n${context()}` }],
      schema: WAKE_RESULT_SCHEMA,
    });
    return (typeof out === "string" ? JSON.parse(out) : out) as TaskResult;
  };
}

/**
 * The short way for Xavier to speak on a channel: `model` runs the checks and writes the
 * words, the notify gate decides, and `send` delivers. What was sent is logged as said.
 */
export function speakThrough(memory: Memory, model: Model, send: (text: string) => void | Promise<void>): void {
  memory.onTaskDue(wakeWithModel(model));
  memory.onNotification(async (n) => {
    const text =
      n.kind === "break"
        ? String(await model.generate({ system: PHRASE, messages: [{ role: "user", content: n.message }] }))
        : n.message;
    await send(text);
  });
}

/** After the initialize response has been written, deliver briefs that waited. */
export async function resumePersonalSession(
  server: { readonly initialized: boolean },
  personal: PersonalAgent,
): Promise<void> {
  if (server.initialized && !personal.connected) await personal.connect();
}

/**
 * Wires `onWake` and, once a client is listening, `onNotify`. Disconnected — `mirror`
 * never connects — due checks stay pending rows. A later `mcp` or `serve` on the same
 * database delivers them, and so does `attachHost`. `connect` with no listener returns without delivering: that
 * would mark the rows delivered to nobody. `scope: "read"` sends the envelope only;
 * `write` and `propose` get the brief. The stored row keeps the full text. Only `user`'s
 * checks run and only their briefs go out: the client on the other end is bound to them (I15). The handler
 * reports `spoken: false`, so the brief is not logged as something the assistant said.
 */
export function attachPersonalAgent(memory: Memory, opts: { user: string; scope?: Scope }): PersonalAgent {
  const scope = opts.scope ?? "write";
  const listeners = new Set<(nudge: Nudge) => void>();
  let connections = 0;
  let stopNotify: (() => void) | null = null;

  const stopWake = memory.onTaskDue(wakeAsBrief, { standIn: true, user: opts.user });

  const connect = async () => {
    if (listeners.size === 0) return;
    connections += 1;
    if (connections === 1) {
      stopNotify = memory.onNotification(
        (n) => {
          const nudge = toNudge(n, scope);
          for (const listener of listeners) listener(nudge);
          return { spoken: false };
        },
        { user: opts.user },
      );
    }
    await memory.notifications.deliver();
  };

  const disconnect = () => {
    connections = Math.max(0, connections - 1);
    if (connections === 0 && stopNotify) {
      stopNotify();
      stopNotify = null;
    }
  };

  return {
    get connected() {
      return connections > 0;
    },
    connect,
    disconnect,
    stop() {
      stopWake();
      stopNotify?.();
      stopNotify = null;
      connections = 0;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function wakeAsBrief(req: DueTask): Promise<TaskResult> {
  return Promise.resolve({
    status: "fired",
    summary: clip(req.job.text, MAX_SUMMARY),
    message: agentBrief(req),
    ...(req.event?.id ? { eventKey: req.event.id } : {}),
  });
}

function toHostBrief(n: Notification): HostBrief {
  const brief = n.message.startsWith(BRIEF_NOTE) ? n.message : `${BRIEF_NOTE}\n\n${n.message}`;
  return {
    notificationId: n.id,
    user: n.user,
    jobId: n.jobId,
    kind: n.kind,
    summary: n.summary,
    brief,
    deliverTo: n.deliverTo,
  };
}

function toNudge(n: Notification, scope: Scope): Nudge {
  const full = n.message.startsWith(BRIEF_NOTE) ? n.message : `${BRIEF_NOTE}\n\n${n.message}`;
  const withheld = scope === "read";
  return {
    jsonrpc: "2.0",
    method: NUDGE_METHOD,
    params: {
      notificationId: n.id,
      user: n.user,
      jobId: n.jobId,
      kind: n.kind,
      summary: withheld ? null : n.summary,
      brief: withheld ? NUDGE_ENVELOPE : full,
    },
  };
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

import { ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { resolveDue, throughDay } from "../core/time.js";
import type { Actor, Entry, EntryPatch, LoopState, NewEntry } from "../core/types.js";
import { OCCASION_TONES } from "../core/types.js";
import { FRESH_FOR_DAYS } from "../recall/recall.js";
import type { Stmt } from "../storage/driver.js";
import {
  type JsonSchema,
  LEAD_KINDS,
  type MemoryTool,
  SLUG,
  type ToolContext,
  cueArg,
  date,
  flag,
  oneOf,
  str,
  tool,
} from "./tools-helpers.js";

const NOTE_EXCLUDES = [
  "id",
  "kind",
  "topic",
  "expires_at",
  "due_at",
  "owner_party",
  "loop_state",
  "recurs_on",
  "occasion_tone",
  "quote",
  "signals",
  "thread",
] as const;

const DAY_MS = 86_400_000;

export function writeTool(ctx: ToolContext): MemoryTool {
  const signals: Record<string, JsonSchema> = ctx.rt.signals.keys.length
    ? {
        signals: { type: "object", description: `Values this fact states, for the app: ${ctx.rt.signals.brief()}.` },
      }
    : {};
  return tool(
    "memory_write",
    "Save one short fact about the user, or correct a saved one by id. Pass note true to store a specific detail that is not a fact yet, or thread true to record a question you still need to ask.",
    {
      ...signals,
      note: {
        type: "boolean",
        description: "Store a journal note instead of a fact. Cues are kept; other fields are not.",
      },
      thread: {
        type: "boolean",
        description:
          "Store a question you could not answer for the user, to ask later. Only text is kept; it is not a fact.",
      },
      text: { type: "string", description: "At most 200 characters, or 1000 for a note." },
      id: { type: "string", description: "To correct a saved fact." },
      kind: { type: "string", enum: [...LEAD_KINDS], description: "Default: attribute." },
      topic: { type: "string", description: "Slug, for general knowledge not about the user." },
      expires_at: { type: "string", description: "YYYY-MM-DD, when a state ends." },
      due_at: {
        type: "string",
        description: "YYYY-MM-DD, or YYYY-MM-DD HH:MM when a time was said: when a commitment is due.",
      },
      owner_party: { type: "string", enum: ["user", "agent"], description: "Who does a commitment." },
      loop_state: { type: "string", enum: ["open", "done", "dropped"] },
      recurs_on: { type: "string", description: "MM-DD, for a yearly date: a birthday, an anniversary." },
      cues: {
        type: "object",
        description:
          "To bring something up in a situation, not at a time: { people, places, activities, objects }, lists of words.",
      },
      occasion_tone: {
        type: "string",
        enum: [...OCCASION_TONES],
        description: "celebrate, quiet (default), or never for a loss.",
      },
      quote: { type: "string", description: "Their own words for this fact, verbatim (kept in their language)." },
    },
    [],
    async (a) => {
      if (flag(a, "thread")) {
        const extra = [...NOTE_EXCLUDES, "note"].filter((k) => k !== "thread" && a[k] !== undefined);
        if (extra.length) throw new ValidationError(["a thread takes only text"]);
        const { id } = await ctx.deps.thread(str(a, "text", true), ctx.b.user, ctx.actor, ctx.b.sessionId);
        return `Recorded [${id}]. This is a question to ask later, not a fact.`;
      }
      if (flag(a, "note")) {
        const extra = NOTE_EXCLUDES.filter((k) => a[k] !== undefined);
        if (extra.length) throw new ValidationError(["a note takes only text and cues"]);
        const { id } = await ctx.deps.note(
          str(a, "text", true),
          ctx.b.user,
          ctx.actor,
          ctx.b.sessionId,
          cueArg(a) ?? null,
        );
        return `Noted [${id}]. This is a note, not a fact.`;
      }
      const tz = await ctx.tz();
      const now = ctx.rt.ctx.now();
      const id = str(a, "id");
      const sig = a.signals === undefined ? null : await provisionalSignals(ctx.rt, ctx.b.user, a.signals, ctx.actor);
      if (id) {
        const e = await ctx.own(id);
        const updated = await ctx.rt.store.edit(e.id, leadPatch(a, e, tz, now), ctx.actor, {
          originMsgIds: await ctx.origin(),
        });
        if (sig) await ctx.rt.signals.commit(sig.extra(updated), sig.touches);
        return `Updated [${updated.id}] to version ${updated.version}.${ruleNote(updated)}`;
      }
      const e = await ctx.rt.store.add(leadEntry(a, ctx.b.user, tz, now, await ctx.origin()), ctx.actor, sig ?? {});
      return `Saved [${e.id}].${e.expiresAt ? ` Until ${throughDay(e.expiresAt, tz)}.` : ""}${ruleNote(e)}`;
    },
  );
}

/**
 * `signals` on a lead write (§2.2): provisional values the app can use this turn, which the
 * reviewer later confirms or corrects. Statements are built once the entry has its id.
 */
export async function provisionalSignals(
  rt: Runtime,
  subject: string,
  raw: unknown,
  actor: Actor,
): Promise<{ extra: (e: Entry) => Stmt[]; touches: { user: string; key: string }[] }> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ValidationError(['signals is an object: {"dog.breed": "husky"}']);
  const writes = await Promise.all(
    Object.entries(raw).map(async ([key, v]) => {
      const checked = await rt.signals.check(key, v);
      if ("issue" in checked) throw new ValidationError([checked.issue]);
      const current = await rt.signals.current(subject, key);
      rt.signals.write(
        { user: subject, key, value: checked.value, sourceEntryId: "-", actor, status: "provisional" },
        current,
      );
      return { key, value: checked.value, current };
    }),
  );
  return {
    extra: (e) =>
      writes.flatMap(
        (w) =>
          rt.signals.write(
            { user: subject, key: w.key, value: w.value, sourceEntryId: e.id, actor, status: "provisional" },
            w.current,
          ).stmts,
      ),
    touches: writes.map((w) => ({ user: subject, key: w.key })),
  };
}

/** `memory_write` arguments (also a post-turn `add_entry`) as a new entry: path from kind and subject (§3.1). */
export function leadEntry(
  a: Record<string, unknown>,
  subject: string,
  tz: string,
  now: Date,
  originMsgIds: string[],
): NewEntry {
  const kind = oneOf(a, "kind", LEAD_KINDS) ?? "attribute";
  const path = topicPath(a);
  const input: NewEntry = {
    path: path ?? `peers/${subject}.md`,
    user: subject,
    content: str(a, "text", true).trim(),
    kind,
    basis: "explicit",
    observedAt: now.toISOString(),
    originMsgIds,
  };
  const quote = str(a, "quote")?.trim();
  if (quote) input.quote = quote;
  const expires = date(a, "expires_at", tz);
  if (expires) input.expiresAt = expires;
  else if (kind === "state") input.expiresAt = defaultExpiry(now);
  if (kind === "commitment" || kind === "goal") input.loopState = "open";
  if (kind === "commitment") {
    const due = date(a, "due_at", tz, resolveDue);
    if (due) input.dueAt = due;
    input.ownerParty = oneOf(a, "owner_party", ["user", "agent"] as const) ?? "user";
  }
  const recursOn = str(a, "recurs_on");
  if (recursOn) input.recursOn = recursOn;
  const tone = oneOf(a, "occasion_tone", OCCASION_TONES);
  if (tone && recursOn) input.occasionTone = tone;
  const cues = cueArg(a);
  if (cues) {
    input.cues = cues;
    input.trigger = input.dueAt ? "time" : "cue";
  }
  return input;
}

/** `memory_edit` arguments (also a post-turn `edit_entry`) as a patch. */
export function leadPatch(a: Record<string, unknown>, e: Entry, tz: string, now: Date): EntryPatch {
  if ((topicPath(a) ?? e.path) !== e.path)
    throw new ValidationError(["a saved fact cannot move to a topic; save it as a new fact"]);
  const patch: EntryPatch = {};
  const text = str(a, "text");
  if (text !== undefined) patch.content = text.trim();
  const kind = oneOf(a, "kind", LEAD_KINDS);
  if (kind) patch.kind = kind;
  const expires = date(a, "expires_at", tz);
  if (expires) patch.expiresAt = expires;
  else if (kind === "state" && !e.expiresAt) patch.expiresAt = defaultExpiry(now);
  const due = date(a, "due_at", tz, resolveDue);
  if (due) patch.dueAt = due;
  const owner = oneOf(a, "owner_party", ["user", "agent"] as const);
  if (owner) patch.ownerParty = owner;
  const quote = str(a, "quote")?.trim();
  if (quote) patch.quote = quote;
  const loop = oneOf(a, "loop_state", ["open", "done", "dropped"] as const satisfies readonly LoopState[]);
  if (loop) patch.loopState = loop;
  const recursOn = str(a, "recurs_on");
  if (recursOn) patch.recursOn = recursOn;
  const tone = oneOf(a, "occasion_tone", OCCASION_TONES);
  if (tone) patch.occasionTone = tone;
  const cues = cueArg(a);
  if (cues) {
    patch.cues = cues;
    if (!e.trigger) patch.trigger = e.dueAt || patch.dueAt ? "time" : "cue";
  }
  if (!Object.keys(patch).length) throw new ValidationError(["nothing to change"]);
  return patch;
}

function topicPath(a: Record<string, unknown>): string | undefined {
  const topic = str(a, "topic")?.trim().toLowerCase().replace(/\s+/g, "-");
  if (topic === undefined) return undefined;
  if (!SLUG.test(topic)) throw new ValidationError(["topic must be a lowercase slug, like dog-training"]);
  return `topics/${topic}.md`;
}

function ruleNote(e: Entry): string {
  if (e.kind !== "instruction") return "";
  return e.ruleConfirmed
    ? " It is now one of the user's standing rules."
    : " It is a candidate rule, not binding until the user confirms it: quote their exact words asking for it, or ask them.";
}

function defaultExpiry(now: Date): string {
  return new Date(now.getTime() + (FRESH_FOR_DAYS.state ?? 61) * DAY_MS).toISOString();
}

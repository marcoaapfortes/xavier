import { NotFoundError, ValidationError } from "../core/errors.js";
import { localStamp, throughDay } from "../core/time.js";
import { newId } from "../core/util.js";
import { cancelJob, createJob, getJob, snoozeJob, WATCH_DAYS } from "../proactive/jobs.js";
import { relationshipPath } from "../recall/render.js";
import { priorSuggestion, SUGGESTION_DAYS, suggestionContent } from "../storage/suggestions.js";
import { type MemoryTool, SLUG, type ToolContext, oneOf, str, tool } from "./tools-helpers.js";

const MAX_EVIDENCE_CHARS = 500;

export function relationshipTool(ctx: ToolContext): MemoryTool {
  return tool(
    "memory_relationship",
    "Save one thing you have learned about being with this user (how they like to be spoken to, how they take news), or correct a saved line by id. It describes the relationship; it does not bind you.",
    {
      text: { type: "string", description: "At most 200 characters, about the two of you." },
      id: { type: "string", description: "To correct a saved line." },
    },
    ["text"],
    async (a) => {
      const path = relationshipPath(ctx.agent);
      const text = str(a, "text", true).trim();
      const id = str(a, "id");
      if (id) {
        const e = await ctx.own(id);
        if (e.path !== path) throw new ValidationError([`[${id}] is not in your relationship file`]);
        const updated = await ctx.rt.store.edit(e.id, { content: text }, ctx.actor, {
          originMsgIds: await ctx.origin(),
        });
        return `Updated [${updated.id}] to version ${updated.version} in ${path}.`;
      }
      const e = await ctx.rt.store.add(
        {
          path,
          user: ctx.b.user,
          content: text,
          kind: "rapport",
          basis: "explicit",
          observedAt: ctx.rt.ctx.now().toISOString(),
          originMsgIds: await ctx.origin(),
        },
        ctx.actor,
      );
      return `Saved [${e.id}] in ${path}. This is what you have learned, not a fact about them.`;
    },
  );
}

export function taskTool(ctx: ToolContext): MemoryTool {
  return tool(
    "memory_task",
    "Track something for the user: a wait, a reminder (at) or a routine (every). Or stop/snooze one by id.",
    {
      what: { type: "string", description: "What to watch for, or the reminder." },
      check: { type: "string", description: "Where to look." },
      at: { type: "string", description: "YYYY-MM-DD [HH:MM]" },
      every: { type: "string", description: "'daily 09:00', 'weekly monday 09:00', 'every 4h'" },
      until: { type: "string", description: `YYYY-MM-DD; default ${WATCH_DAYS} days. With snooze: when to resume.` },
      id: { type: "string" },
      action: { type: "string", enum: ["stop", "snooze"] },
    },
    [],
    async (a) => {
      const id = str(a, "id");
      const action = oneOf(a, "action", ["stop", "snooze"] as const);
      if (id || action) {
        if (!id || !action) throw new ValidationError(["stopping or snoozing needs both id and action"]);
        const job = await getJob(ctx.rt, id);
        if (job?.user !== ctx.b.user) throw new NotFoundError(`watch ${id}`);
        if (action === "stop") {
          await cancelJob(ctx.rt, id);
          return `Stopped [${id}].`;
        }
        const next = await snoozeJob(ctx.rt, id, str(a, "until", true));
        return `Snoozed [${id}] until ${localStamp(next.nextCheckAt ?? "", await ctx.tz())}.`;
      }
      const what = str(a, "what", true).trim();
      const at = str(a, "at");
      const every = str(a, "every");
      const check = str(a, "check");
      const until = str(a, "until");
      if (at && every) throw new ValidationError(["use at for a reminder or every for a routine, not both"]);
      const tz = await ctx.tz();
      const job = await createJob(
        ctx.rt,
        ctx.b.user,
        {
          kind: at ? "reminder" : every ? "routine" : "watch",
          text: what,
          ...(check ? { body: check.trim() } : {}),
          ...(at ? { at } : {}),
          ...(every ? { schedule: every } : {}),
          ...(until ? { expiresAt: until } : {}),
          ...(ctx.b.sessionId ? { deliverTo: ctx.b.sessionId } : {}),
        },
        ctx.actor,
        await ctx.origin(),
      );
      if (job.kind === "reminder") return `Reminder [${job.id}] set for ${localStamp(job.nextCheckAt ?? "", tz)}.`;
      if (job.kind === "routine") return `Routine [${job.id}] set; next run ${localStamp(job.nextCheckAt ?? "", tz)}.`;
      return `Watching [${job.id}]${job.expiresAt ? ` until ${throughDay(job.expiresAt, tz)}` : ""}.`;
    },
  );
}

export function forgetTool(ctx: ToolContext): MemoryTool {
  return tool(
    "memory_forget",
    "Permanently delete a memory the user asked you to forget.",
    { id: { type: "string" } },
    ["id"],
    async (a) => {
      const e = await ctx.own(str(a, "id", true));
      const result = await ctx.deps.forget(e.id);
      const others = result.entryIds.length - 1;
      return `Forgotten.${others > 0 ? ` ${others} related ${others === 1 ? "memory was" : "memories were"} deleted with it.` : ""} Do not use or repeat it for the rest of this conversation.`;
    },
  );
}

export function suggestTool(ctx: ToolContext): MemoryTool {
  return tool(
    "memory_suggest",
    "Propose a fact about the user that you learned second-hand, with your evidence. A reviewer decides whether it becomes memory.",
    {
      text: { type: "string", description: "The fact, at most 200 characters." },
      evidence: { type: "string", description: `Where you saw it, at most ${MAX_EVIDENCE_CHARS} characters.` },
    },
    ["text", "evidence"],
    async (a) => {
      const text = str(a, "text", true).trim();
      const evidence = str(a, "evidence", true).trim();
      const issues: string[] = [];
      if (!text) issues.push("text is empty");
      if (text.length > 200) issues.push("text is longer than 200 characters");
      if (!evidence) issues.push("evidence is empty");
      if (evidence.length > MAX_EVIDENCE_CHARS) issues.push(`evidence is longer than ${MAX_EVIDENCE_CHARS} characters`);
      if (issues.length) throw new ValidationError(issues);
      const prior = await priorSuggestion(ctx.rt.ctx, ctx.b.user, text);
      if (prior?.end === null) return `Already suggested [${prior.id}]; a reviewer decides whether it becomes memory.`;
      if (prior?.end === "rejected")
        throw new ValidationError([
          `a reviewer rejected this fact [${prior.id}]${prior.reason ? `: ${prior.reason}` : ""}`,
        ]);
      if (prior?.end === "accepted" || prior?.end === "duplicate") return `Already in memory [${prior.id}].`;
      const { ctx: rtCtx } = ctx.rt;
      const now = rtCtx.now();
      const id = newId("j", now);
      await rtCtx.db.execute(
        `INSERT INTO journal (id, ns, subject, type, content, session_id, author, agent_id, created_at)
         VALUES (?, ?, ?, 'proposal', ?, ?, ?, ?, ?)`,
        [
          id,
          rtCtx.ns,
          ctx.b.user,
          suggestionContent(text, evidence),
          ctx.b.sessionId ?? null,
          ctx.actor.author,
          ctx.actor.agentId ?? null,
          now.toISOString(),
        ],
      );
      return `Suggested [${id}]. A reviewer decides within ${SUGGESTION_DAYS} days whether it becomes memory.`;
    },
  );
}

export function howtoTool(ctx: ToolContext): MemoryTool {
  return tool(
    "memory_howto",
    "Save something about how to get work done (a site that blocks bots, an API quirk, a workflow that worked) to procedures/<name>.md. Never put personal data here.",
    {
      name: { type: "string", description: "A lowercase slug, like site-x or invoices." },
      text: { type: "string", description: "One lesson, at most 200 characters." },
    },
    ["name", "text"],
    async (a) => {
      const name = str(a, "name", true);
      if (!SLUG.test(name)) throw new ValidationError(["name must be a lowercase slug, like site-x"]);
      const text = str(a, "text", true).trim();
      const personal = personalIn(text, ctx.b.user);
      if (personal)
        throw new ValidationError([`procedures hold no personal data (found ${personal}); use memory_suggest`]);
      const e = await ctx.rt.store.add(
        {
          path: `procedures/${name}.md`,
          user: null,
          content: text,
          kind: "attribute",
          basis: "explicit",
          observedAt: ctx.rt.ctx.now().toISOString(),
        },
        ctx.actor,
      );
      return `Saved [${e.id}] to procedures/${name}.md.`;
    },
  );
}

const PERSONAL: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+\.[\w.]+/, "an email address"],
  [/\+?\d[\d\s().-]{7,}\d/, "a phone number"],
  [/\b(the user|user's|my|i|i'm|me|he|she|his|her)\b/i, "a reference to a person"],
];

/** What in a how-to lesson looks personal, or undefined. A lesson is about a site or a tool, never someone. */
export function personalIn(text: string, user: string): string | undefined {
  if (user && text.toLowerCase().includes(user.toLowerCase())) return "the user's id";
  return PERSONAL.find(([re]) => re.test(text))?.[1];
}

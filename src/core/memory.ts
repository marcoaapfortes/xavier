import { Agents } from "../agent/agents.js";
import { captureTurn } from "../agent/capture.js";
import { Sessions, type LogMessage } from "../agent/sessions.js";
import type { ReviewResult } from "../agent/sessions-review.js";
import { transformersEmbedder } from "../integrations/transformers.js";
import { backfillSignal, setSignal } from "../pipeline/backfill.js";
import { garden, type TidyOptions } from "../pipeline/gardener.js";
import { listNotifications, type NotificationStatus } from "../proactive/gate.js";
import { cancelJob, createJob, getJob, listJobs, publicJob, snoozeJob, type NewJob } from "../proactive/jobs.js";
import { Wakeups, type LoggedEvent, type TaskResult } from "../proactive/wakeups.js";
import { Vectors } from "../recall/embed.js";
import { buildInstructions, instructionParts, type InstructionsOptions } from "../recall/instructions.js";
import { recall, recordRecall, type RecallOptions } from "../recall/recall.js";
import { readPath, writePath, type PathOptions } from "../recall/render.js";
import { browse, exportFiles, listPaths, listSubjects, stats, type BrowseOptions } from "../storage/data.js";
import type { EntryStore, StoreContext } from "../storage/entries.js";
import { forgetEntry, forgetSubject, forgottenFlags, listErasures } from "../storage/forget.js";
import { approveInferred, declineInferred, listInferred, rejectRule } from "../storage/inferences.js";
import { assertSchema, migrate } from "../storage/migrate.js";
import { getSubject, mergeSubjects, resolveSubject, setSubject } from "../storage/subjects.js";
import { ValidationError } from "./errors.js";
import {
  buildProfile,
  explainMemoryEntry,
  listOccasions,
  listRules,
  storedSecret,
  writeNote,
  writeThread,
} from "./memory-helpers.js";
import {
  flushSession,
  nextMaintenanceTime,
  reviewDueSessions,
  runLazyMaintenance,
  runTick,
} from "./memory-maintenance.js";
import type { ForgetListener, Memory, MemoryOptions } from "./memory-types.js";
import { resolveOptions, Runtime } from "./runtime.js";
import { validTimezone } from "./time.js";
import type { Actor, Cues, EntryPatch, ErasureReceipt, NewEntry, OccasionTone, RequestedVia } from "./types.js";

export { MAX_NOTE_CHARS } from "./memory-helpers.js";
export type { Explanation, ForgetListener, Memory, MemoryOptions, Profile, TickResult } from "./memory-types.js";

export function createMemory(options: MemoryOptions): Memory {
  if (options.timezone !== undefined && validTimezone(options.timezone) !== options.timezone) {
    throw new ValidationError([`unknown timezone: ${options.timezone}`]);
  }
  const ctx: StoreContext = {
    db: options.db,
    ns: options.ns ?? "default",
    now: options.now ?? (() => new Date()),
    timezone: options.timezone,
  };
  const rt = new Runtime(ctx, resolveOptions(options), options);
  const embedder = options.embed === "local" ? transformersEmbedder() : options.embed;
  if (embedder) ctx.vectors = new Vectors(ctx, embedder, (err) => rt.fail("embed", err));
  const vectors = ctx.vectors;
  const store: EntryStore = rt.store;
  const sessions = new Sessions(rt);
  const listeners = new Set<ForgetListener>();

  const applySchema = async () => {
    const result = await migrate(ctx.db, ctx.now);
    await rt.signals.closeUndeclared();
    return result;
  };
  let ready: Promise<unknown> | null = null;
  const checked = async () => {
    ready ??= (options.autoMigrate === false ? assertSchema(ctx.db) : applySchema()).catch((err: unknown) => {
      ready = null;
      throw err;
    });
    await ready;
  };
  const guarded =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await checked();
      const result = await fn(...args);
      rt.maintain();
      return result;
    };

  const afterForget = async (receipt: ErasureReceipt, ids: string[]) => {
    vectors?.evict();
    for (const l of listeners) await l(receipt, ids);
  };
  const secret = async () => options.secret ?? (await storedSecret(ctx));
  const forget = async (target: string | { user: string }, opts: { requestedVia?: RequestedVia } = {}) => {
    if (typeof target === "string") return forgetEntry(ctx, target, await secret(), { ...opts, afterForget });
    return forgetSubject(ctx, target.user, await secret(), { ...opts, afterForget });
  };
  const wakeups = new Wakeups({ rt, sessions });
  const agents = new Agents({
    rt,
    sessions,
    ready: checked,
    forget: (id) => forget(id, { requestedVia: "user_tool" }),
    note: guarded((text: string, subject: string, actor: Actor, sessionId?: string | null, cues?: Cues | null) =>
      writeNote(ctx, text, { user: subject, actor, sessionId, cues }),
    ),
    thread: guarded((text: string, subject: string, actor: Actor, sessionId?: string | null) =>
      writeThread(ctx, text, { user: subject, actor, sessionId }),
    ),
  });

  rt.maintenanceTask = () => runLazyMaintenance(rt, sessions, vectors);

  return {
    namespace: ctx.ns,
    async migrate() {
      const result = await applySchema();
      ready = null;
      return result;
    },
    useModel(model) {
      rt.opts.models.reviewer ??= model;
      rt.opts.models.gardener ??= model;
    },
    users: {
      get: guarded((id: string) => getSubject(ctx, id)),
      set: guarded((id: string, settings: { timezone?: string; locale?: string }) => setSubject(ctx, id, settings)),
      merge: guarded((from: string, into: string, opts?: { actor?: Actor }) =>
        mergeSubjects(rt, from, into, opts?.actor),
      ),
      list: guarded((opts?: { query?: string; cursor?: string | null; limit?: number }) => listSubjects(rt, opts)),
    },
    browse: guarded(async (opts: BrowseOptions = {}) =>
      browse(rt, opts.user ? { ...opts, user: await resolveSubject(ctx, opts.user) } : opts),
    ),
    stats: guarded(async (opts: { user?: string | null } = {}) =>
      stats(rt, { user: opts.user ? await resolveSubject(ctx, opts.user) : (opts.user ?? null) }),
    ),
    paths: guarded(async (subject: string) => listPaths(rt, await resolveSubject(ctx, subject))),
    export: guarded(async (opts: { user: string }) =>
      exportFiles(rt, opts.user && (await resolveSubject(ctx, opts.user))),
    ),
    profile: guarded((subject: string) => buildProfile(rt, subject)),
    signals: {
      get: guarded((subject: string, opts?: { includeProvisional?: boolean }) => rt.signals.get(subject, opts)),
      list: guarded((subject: string, opts?: { all?: boolean; key?: string }) => rt.signals.list(subject, opts)),
      query: guarded((filter: Record<string, unknown>, opts?: { includeProvisional?: boolean; limit?: number }) =>
        rt.signals.query(filter, opts),
      ),
      set: guarded((subject: string, key: string, value: unknown, opts?: { actor?: Actor; sourceEntryId?: string }) =>
        setSignal(rt, subject, key, value, opts),
      ),
      onChange: (listener) => rt.signals.onChange(listener),
      backfill: guarded((key: string, opts?: { limit?: number }) => backfillSignal(rt, key, opts)),
    },
    prompt: guarded((opts: InstructionsOptions) => {
      if (!opts.user) throw new ValidationError(["prompt() needs the user it is for"]);
      return buildInstructions(rt, opts);
    }),
    promptParts: guarded((opts: InstructionsOptions) => {
      if (!opts.user) throw new ValidationError(["promptParts() needs the user it is for"]);
      return instructionParts(rt, opts);
    }),
    rules: {
      list: guarded((subject: string) => listRules(rt, subject)),
      confirm: guarded((id: string) => store.confirmRule(id)),
      reject: guarded((id: string) => rejectRule(rt, id)),
    },
    upcoming: guarded((subject: string, opts?: { days?: number; tones?: OccasionTone[] }) =>
      listOccasions(rt, subject, opts),
    ),
    recall: guarded(async (query: string, opts?: RecallOptions) => {
      const results = await recall(ctx, query, opts);
      const ids = results.filter((r) => r.source === "entry").map((r) => r.id);
      if (ids.length) rt.background("recall", () => recordRecall(ctx, ids));
      return results;
    }),
    read: guarded((path: string, opts?: PathOptions) => readPath(ctx, path, opts)),
    history: guarded((id: string) => store.history(id)),
    explain: guarded((id: string) => explainMemoryEntry(rt, id)),
    note: guarded((text: string, opts: { user: string; actor?: Actor; sessionId?: string | null; cues?: Cues }) =>
      writeNote(ctx, text, opts),
    ),
    importFile: guarded((path: string, content: string, opts: PathOptions & { actor?: Actor } = {}) =>
      writePath(ctx, store, path, content, opts.actor ?? { author: "user" }, opts),
    ),
    facts: {
      get: guarded((id: string) => store.get(id)),
      add: guarded((input: NewEntry, actor: Actor) => store.add(input, actor)),
      edit: guarded((id: string, patch: EntryPatch, actor: Actor, opts?: { expectedVersion?: number }) =>
        store.edit(id, patch, actor, opts),
      ),
      replace: guarded(
        (
          oldId: string,
          input: Partial<NewEntry> & Pick<NewEntry, "content">,
          actor: Actor,
          opts?: { expectedVersion?: number },
        ) => store.supersede(oldId, input, actor, opts),
      ),
      archive: guarded((id: string, reason: string, actor: Actor, opts?: { expectedVersion?: number }) =>
        store.archive(id, reason, actor, opts),
      ),
    },
    sessions: {
      log: guarded(async (sessionId: string | null | undefined, message: LogMessage) => {
        if (message.user) message = { ...message, user: await resolveSubject(ctx, message.user) };
        const logged = await sessions.log(sessionId, message);
        if (rt.opts.capture === "post-turn" && message.role === "assistant" && !logged.duplicate) {
          rt.background("postTurn", () => captureTurn(rt, sessions, logged.sessionId, logged.user));
        }
        return logged;
      }),
      messages: guarded((sessionId: string, opts?: { limit?: number }) => sessions.messages(sessionId, opts)),
      end: guarded((sessionId: string) => sessions.end(sessionId)),
      forgotten: guarded(async (subject: string, texts: string[]) => forgottenFlags(ctx, secret, subject, texts)),
      retry: guarded((sessionId: string) => sessions.retry(sessionId)),
    },
    review: guarded(
      (target?: string | { limit?: number }): Promise<ReviewResult | ReviewResult[]> =>
        typeof target === "string" ? flushSession(sessions, target) : reviewDueSessions(sessions, target),
    ) as Memory["review"],
    tidy: guarded((opts?: TidyOptions) => garden(rt, opts)),
    tick: guarded((opts?: { reviews?: number; tidies?: number; tasks?: number; embeds?: number; breaks?: number }) =>
      runTick(rt, sessions, wakeups, vectors, opts),
    ),
    next: guarded(() => nextMaintenanceTime(rt, sessions, wakeups, vectors)),
    inferences: {
      list: guarded((subject: string, opts?: { limit?: number }) => listInferred(rt, subject, opts)),
      confirm: guarded((id: string, opts: { actor?: Actor } = {}) => approveInferred(rt, id, opts.actor)),
      reject: guarded((id: string, opts: { actor?: Actor } = {}) => declineInferred(rt, id, opts.actor)),
    },
    forAgent: (opts) => agents.forAgent(opts),
    forget: guarded(forget),
    erasures: guarded(() => listErasures(ctx)),
    onForget(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tasks: {
      list: guarded((subject: string, opts?: { all?: boolean }) => listJobs(rt, subject, opts)),
      get: guarded(async (id: string) => {
        const job = await getJob(rt, id);
        return job ? publicJob(job) : null;
      }),
      create: guarded((subject: string, job: NewJob, opts: { actor?: Actor; originMsgIds?: string[] } = {}) =>
        createJob(rt, subject, job, opts.actor ?? { author: "app" }, opts.originMsgIds ?? []),
      ),
      cancel: guarded((id: string) => cancelJob(rt, id)),
      snooze: guarded((id: string, until: string) => snoozeJob(rt, id, until)),
      run: guarded((opts?: { limit?: number }) => wakeups.run(opts)),
      claimDue: guarded((opts?: { limit?: number }) => wakeups.due(opts)),
      complete: guarded((jobId: string, result: TaskResult, leaseToken: string) =>
        wakeups.complete(jobId, result, leaseToken),
      ),
      next: guarded(() => wakeups.next()),
    },
    addCheck: (tool, check) => wakeups.registerProbe(tool, check),
    onTaskDue: (handler, opts) => wakeups.onWake(handler, opts),
    onNotification: (handler, opts) => wakeups.onNotify(handler, opts),
    notifications: {
      deliver: guarded((opts?: { limit?: number }) => wakeups.deliver(opts)),
      list: guarded((subject: string, opts?: { status?: NotificationStatus; limit?: number }) =>
        listNotifications(rt, subject, opts),
      ),
      opened: guarded((id: string) => wakeups.opened(id)),
      feedback: guarded((id: string, value: "useful" | "not_for_me" | "snooze" | "stop") =>
        wakeups.feedback(id, value),
      ),
    },
    events: {
      log: guarded(async (subject: string, event: LoggedEvent) =>
        wakeups.logEvent(subject && (await resolveSubject(ctx, subject)), event),
      ),
    },
    onEvent: (listener) => rt.onEvent(listener),
    idle: () => rt.settle(),
  };
}

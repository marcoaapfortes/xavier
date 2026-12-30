import type { StoreContext } from "./entries-checks.js";
import { contentHash, definedOnly, instant, normalizeCues, normalizeQuote, observerOf } from "./entries-validate.js";
import { AuthorityError, ValidationError } from "../core/errors.js";
import type { Actor, Entry, EntryPatch, NewEntry } from "../core/types.js";
import { jsonList, newId } from "../core/util.js";

const MIN_RULE_QUOTE_CHARS = 10;
const DAY_MS = 86_400_000;

export type PrefetchedUserMessages = ReadonlyMap<string, { user: string; content: string } | null>;

export function citing(e: Entry, originMsgIds: readonly string[] = []): Entry {
  return originMsgIds.length ? { ...e, originMsgIds: [...new Set([...e.originMsgIds, ...originMsgIds])] } : e;
}

export async function editedEntry(
  ctx: StoreContext,
  current: Entry,
  patch: EntryPatch,
  actor: Actor,
  at: string,
  prefetchedMsgs?: PrefetchedUserMessages,
): Promise<Entry> {
  if (current.status !== "active")
    throw new ValidationError([`${current.id} is ${current.status}; only active entries can be edited`]);
  let next: Entry = {
    ...current,
    ...definedOnly(patch),
    version: current.version + 1,
    author: actor.author,
    agentId: actor.agentId ?? null,
    updatedAt: at,
  };
  if (patch.cues) next.cues = normalizeCues(patch.cues);
  next = {
    ...next,
    observedAt: instant(next.observedAt) ?? next.observedAt,
    expiresAt: instant(next.expiresAt),
    dueAt: instant(next.dueAt),
  };
  next.observer = observerOf(next.path, next.observer);
  next.contentHash = await contentHash(next.content);
  if (
    current.ruleConfirmed &&
    (actor.author === "reviewer" || actor.author === "gardener") &&
    (next.contentHash !== current.contentHash || next.kind !== "instruction")
  ) {
    throw new ValidationError([
      `${current.id} is one of the user's confirmed rules; propose new text with supersede_entry, and the user confirms it (I14)`,
    ]);
  }
  next = await withRule(ctx, next, actor, current, prefetchedMsgs);
  return withBaseline(ctx, next);
}

export async function buildSupersession(
  ctx: StoreContext,
  old: Entry,
  input: Partial<NewEntry> & Pick<NewEntry, "content">,
  actor: Actor,
  at: string,
  prefetchedMsgs?: PrefetchedUserMessages,
): Promise<{ entry: Entry; retired: Entry | null }> {
  if (old.status !== "active") {
    throw new ValidationError([`${old.id} is ${old.status}; only an active entry can be superseded (I12)`]);
  }
  if (actor.author === "gardener" && old.author === "user") {
    throw new AuthorityError("the gardener may not supersede the user's entries (I5)");
  }
  let entry = await withRule(
    ctx,
    await buildEntry(
      ctx,
      {
        path: old.path,
        user: old.user,
        kind: old.kind,
        entities: old.entities,
        ...definedOnly(input),
        content: input.content,
      },
      actor,
      at,
    ),
    actor,
    undefined,
    prefetchedMsgs,
  );
  const issues: string[] = [];
  if (entry.path !== old.path || entry.user !== old.user) {
    issues.push("a superseding entry keeps the path and subject of the entry it replaces");
  }
  if (entry.contentHash === old.contentHash) issues.push("the new content is the same fact; nothing to supersede");
  const keepsRule = old.ruleConfirmed !== null && actor.author !== "user";
  if (keepsRule && entry.kind !== "instruction")
    issues.push(`${old.id} is a confirmed rule; it can only be replaced by a rule`);
  if (issues.length) throw new ValidationError(issues);
  if (keepsRule && !entry.ruleConfirmed) {
    entry = { ...entry, replaces: old.id };
    return { entry, retired: null };
  }
  const retired: Entry = {
    ...old,
    status: "superseded",
    supersededBy: entry.id,
    version: old.version + 1,
    updatedAt: at,
  };
  return { entry, retired };
}

export async function buildEntry(ctx: StoreContext, input: NewEntry, actor: Actor, at: string): Promise<Entry> {
  const kind = input.kind;
  const loopDefault = kind === "commitment" || kind === "goal" ? "open" : null;
  const rawContent: unknown = input.content;
  const trimmed = typeof rawContent === "string" ? rawContent.trim() : (rawContent as string);
  return withBaseline(ctx, {
    id: newId("e", ctx.now()),
    ns: ctx.ns,
    path: input.path,
    user: input.user ?? null,
    content: trimmed,
    version: 1,
    author: actor.author,
    agentId: actor.agentId ?? null,
    status: "active",
    supersededBy: null,
    originMsgIds: input.originMsgIds ?? [],
    evidenceEventId: input.evidenceEventId ?? null,
    suggestionId: input.suggestionId ?? null,
    kind,
    basis: input.basis ?? "explicit",
    premiseIds: input.premiseIds ?? [],
    entities: input.entities ?? [],
    mentions: 1,
    observedAt: instant(input.observedAt) ?? at,
    expiresAt: instant(input.expiresAt),
    contentHash: await contentHash(typeof rawContent === "string" ? rawContent : ""),
    observer: input.observer ?? observerOf(input.path),
    quote: input.quote ?? null,
    confidence: input.confidence ?? null,
    dueAt: instant(input.dueAt),
    loopState: input.loopState ?? loopDefault,
    trigger: input.trigger ?? null,
    cues: input.cues ? normalizeCues(input.cues) : null,
    salience: input.salience ?? null,
    ownerParty: input.ownerParty ?? null,
    outcomeOf: input.outcomeOf ?? null,
    valence: input.valence ?? null,
    lastConfirmedAt: null,
    recursOn: input.recursOn ?? null,
    occasionTone: input.occasionTone ?? (input.recursOn ? "quiet" : null),
    lastSeenAt: null,
    periodDays: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    archivedBy: null,
    archivedReason: null,
    lastRecalledAt: null,
    recallCount: 0,
    ruleConfirmed: null,
    replaces: null,
  });
}

export async function withRule(
  ctx: StoreContext,
  e: Entry,
  actor: Actor,
  previous?: Entry,
  prefetchedMsgs?: PrefetchedUserMessages,
): Promise<Entry> {
  let rule: Entry["ruleConfirmed"] = null;
  if (e.kind !== "instruction") rule = null;
  else if (actor.author === "user") rule = "user";
  else if (previous?.ruleConfirmed && previous.kind === "instruction" && previous.contentHash === e.contentHash)
    rule = previous.ruleConfirmed;
  else if (
    actor.author === "lead" &&
    e.quote &&
    e.quote !== previous?.quote &&
    normalizeQuote(e.quote).length >= MIN_RULE_QUOTE_CHARS &&
    (await quotedByUser(ctx, e, e.quote, prefetchedMsgs))
  )
    rule = "user_words";
  return { ...e, ruleConfirmed: rule };
}

/** Whether `quote` is in a message the user sent, among those the entry cites. */
export async function quotedByUser(
  ctx: StoreContext,
  e: Pick<Entry, "user" | "originMsgIds">,
  quote: string,
  prefetchedMsgs?: PrefetchedUserMessages,
): Promise<boolean> {
  const q = normalizeQuote(quote);
  if (!q || !e.originMsgIds.length || !e.user) return false;
  if (prefetchedMsgs && e.originMsgIds.every((id) => prefetchedMsgs.has(id))) {
    return e.originMsgIds.some((id) => {
      const m = prefetchedMsgs.get(id);
      return m?.user === e.user && normalizeQuote(m.content).includes(q);
    });
  }
  const { rows } = await ctx.db.execute(
    `SELECT m.content FROM messages m JOIN sessions s ON s.ns = m.ns AND s.session_id = m.session_id
      WHERE m.ns = ? AND m.role = 'user' AND s.subject = ? AND m.id IN (SELECT value FROM json_each(?))`,
    [ctx.ns, e.user, jsonList(e.originMsgIds)],
  );
  return rows.some((r) => normalizeQuote(String(r.content)).includes(q));
}

async function withBaseline(ctx: StoreContext, e: Entry): Promise<Entry> {
  const habit = e.kind === "attribute" && e.basis === "inferred" && e.trigger === "cue" && e.premiseIds.length >= 2;
  if (!habit) return e.lastSeenAt == null && e.periodDays == null ? e : { ...e, lastSeenAt: null, periodDays: null };
  const { rows } = await ctx.db.execute(
    "SELECT observed_at FROM entries WHERE ns = ? AND id IN (SELECT value FROM json_each(?))",
    [ctx.ns, jsonList(e.premiseIds)],
  );
  const times = rows
    .map((r) => Date.parse(typeof r.observed_at === "string" ? r.observed_at : ""))
    .filter((t) => !Number.isNaN(t))
    .sort((a, b) => a - b);
  if (times.length < 2) return { ...e, lastSeenAt: null, periodDays: null };
  const gaps = times
    .slice(1)
    .map((t, i) => t - (times[i] ?? t))
    .filter((g) => g > 0)
    .sort((a, b) => a - b);
  const gap = gaps[Math.floor(gaps.length / 2)] ?? DAY_MS;
  const latest = times.at(-1) ?? 0;
  return {
    ...e,
    lastSeenAt: new Date(latest).toISOString(),
    periodDays: Math.max(1, Math.round(gap / DAY_MS)),
  };
}

import { ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import { resolveDue } from "../core/time.js";
import { OCCASION_TONES, TRIGGERS, VALENCES, type EntryPatch, type NewEntry } from "../core/types.js";
import { normalizeQuote, validatePath, type BatchOp } from "../storage/entries.js";
import { FORGOTTEN } from "../storage/forget.js";
import {
  REVIEW_SCHEMA,
  REVIEWER_KINDS,
  STATE_DAYS,
  type RangeMessage,
  type ReviewPlan,
  type ShownEvent,
  type ShownNote,
} from "./reviewer-schema.js";
import { cues, date, DAY_MS, list, oneOf, str, version } from "./shared.js";

const NOTE_PROMOTION = "a note becomes a fact only with a premise entry and a user message that confirms it";

export async function toBatchOp(
  rt: Runtime,
  subject: string,
  tz: string,
  refs: Map<string, RangeMessage>,
  o: Record<string, unknown>,
  dropped: string[],
  label: string,
  notes: readonly ShownNote[],
  events: readonly ShownEvent[],
  plan: ReviewPlan,
): Promise<BatchOp> {
  const op = o.op;
  if (op === "add_entry") {
    const kind = oneOf(o, "kind", REVIEWER_KINDS, true);
    const basis = oneOf(o, "basis", ["explicit", "inferred"] as const) ?? "explicit";
    const content = str(o, "text", true).trim();
    const promoted = matchingNote(notes, str(o, "note_id"), content);
    const event = citedEvent(o, events, plan);
    const from =
      promoted || event ? (o.from === undefined ? [] : cited(o, refs, false)) : cited(o, refs, basis === "explicit");
    const path = str(o, "path") ?? `peers/${subject}.md`;
    const pathIssues = validatePath(path, subject);
    if (!pathIssues.length && !/^(peers|people|topics)\//.test(path))
      pathIssues.push("the reviewer writes to peers/, people/ or topics/");
    if (pathIssues.length) throw new ValidationError(pathIssues);
    const eventOnly = !!event && !from.some((m) => m.role === "user");
    const lastFrom = from.at(-1);
    const observedAt = lastFrom ? lastFrom.createdAt : (event?.at ?? rt.ctx.now().toISOString());
    const input: NewEntry = {
      path,
      user: subject,
      content,
      kind,
      basis: promoted || eventOnly ? "inferred" : basis,
      originMsgIds: from.map((m) => m.id),
      evidenceEventId: event?.id ?? null,
      observedAt,
      ...fields(o, tz, from, dropped, label, event?.witnesses ?? []),
    };
    if (o.premise_ids !== undefined) input.premiseIds = list(o, "premise_ids");
    if (promoted) assertPromotion(promoted, input.premiseIds ?? [], from);
    if (kind === "state" && !input.expiresAt)
      input.expiresAt = new Date(Date.parse(observedAt) + STATE_DAYS * DAY_MS).toISOString();
    if ((kind === "commitment" || kind === "goal") && !input.loopState) input.loopState = "open";
    if (kind === "commitment" && !input.ownerParty) input.ownerParty = "user";
    return { op: "add", input };
  }

  const id = str(o, "id", true);
  const current = await rt.store.get(id);
  if (current?.user !== subject) throw new ValidationError([`no entry ${id} for this subject`]);
  const expectedVersion = version(o);

  if (op === "archive_entry") return { op: "archive", id, reason: str(o, "reason", true), expectedVersion };
  if (op === "confirm_entry") {
    const from = cited(o, refs, true);
    const lastFrom = from.at(-1);
    if (!lastFrom) throw new ValidationError(['"from" must cite the messages it comes from, like ["m3"]']);
    return { op: "confirm", id, at: lastFrom.createdAt, originMsgIds: from.map((m) => m.id), expectedVersion };
  }
  if (op === "supersede_entry") {
    const from = cited(o, refs, true);
    const lastFrom = from.at(-1);
    if (!lastFrom) throw new ValidationError(['"from" must cite the messages it comes from, like ["m3"]']);
    const kind = oneOf(o, "kind", REVIEWER_KINDS);
    const observedAt = lastFrom.createdAt;
    const input: Partial<NewEntry> & Pick<NewEntry, "content"> = {
      content: str(o, "text", true).trim(),
      originMsgIds: from.map((m) => m.id),
      observedAt,
      ...fields(o, tz, from, dropped, label, []),
    };
    if (kind) input.kind = kind;
    const k = kind ?? current.kind;
    if ((k === "commitment" || k === "goal") && !input.loopState) input.loopState = "open";
    if (k === "state" && !input.expiresAt)
      input.expiresAt = new Date(Date.parse(observedAt) + STATE_DAYS * DAY_MS).toISOString();
    if (k === "commitment" && !input.ownerParty) input.ownerParty = current.ownerParty ?? "user";
    return { op: "supersede", id, input, expectedVersion };
  }
  if (op === "edit_entry") {
    const from = cited(o, refs, false);
    const patch: EntryPatch = { ...fields(o, tz, from, dropped, label, []) };
    const text = str(o, "text");
    if (text !== undefined) patch.content = text.trim();
    const kind = oneOf(o, "kind", REVIEWER_KINDS);
    if (kind) patch.kind = kind;
    if (kind === "state" && !current.expiresAt && !patch.expiresAt) {
      patch.expiresAt = new Date(rt.ctx.now().getTime() + STATE_DAYS * DAY_MS).toISOString();
    }
    if (!Object.keys(patch).length) throw new ValidationError(["nothing to change"]);
    return { op: "edit", id, patch, originMsgIds: from.map((m) => m.id), expectedVersion };
  }
  throw new ValidationError([
    `unknown op; use one of ${REVIEW_SCHEMA.properties.ops.items.properties.op.enum.join(", ")}`,
  ]);
}

export function cited(o: Record<string, unknown>, refs: Map<string, RangeMessage>, required: boolean): RangeMessage[] {
  const from = o.from === undefined ? [] : list(o, "from");
  if (required && !from.length) throw new ValidationError(['"from" must cite the messages it comes from, like ["m3"]']);
  const out: RangeMessage[] = [];
  for (const ref of from) {
    const m = refs.get(ref);
    if (!m) throw new ValidationError([`${ref} is not a message in this range`]);
    if (m.content === FORGOTTEN) throw new ValidationError([`${ref} was forgotten; nothing may be saved from it`]);
    out.push(m);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

export function citedEvent(
  o: Record<string, unknown>,
  events: readonly ShownEvent[],
  plan: ReviewPlan,
): ShownEvent | undefined {
  const id = str(o, "event_id");
  if (!id) return undefined;
  const event = events.find((e) => e.id === id);
  if (!event) throw new ValidationError(["event_id is not an app event in this review"]);
  if (plan.usedEvents.has(id)) throw new ValidationError(["that event is already used in this review"]);
  plan.usedEvents.add(id);
  return event;
}

function fields(
  o: Record<string, unknown>,
  tz: string,
  from: RangeMessage[],
  dropped: string[],
  label: string,
  witnesses: readonly string[],
): Partial<NewEntry> {
  const out: Partial<NewEntry> = {};
  const quote = str(o, "quote")?.trim();
  if (quote) {
    const q = normalizeQuote(quote);
    const inMessage = from.some((m) => m.role === "user" && normalizeQuote(m.content).includes(q));
    const inEvent = witnesses.some((w) => normalizeQuote(w).includes(q));
    if (inMessage || inEvent) out.quote = quote;
    else dropped.push(`${label}: the quote is not in the subject's cited messages, so it was left out`);
  }
  const confidence = oneOf(o, "confidence", ["high", "medium", "low"] as const);
  if (confidence) out.confidence = confidence;
  const expires = date(o, "expires_at", tz);
  if (expires) out.expiresAt = expires;
  const due = date(o, "due_at", tz, resolveDue);
  if (due) out.dueAt = due;
  const owner = oneOf(o, "owner_party", ["user", "agent"] as const);
  if (owner) out.ownerParty = owner;
  const loop = oneOf(o, "loop_state", ["open", "done", "dropped"] as const);
  if (loop) out.loopState = loop;
  if (o.entities !== undefined) out.entities = list(o, "entities");
  const outcomeOf = str(o, "outcome_of");
  if (outcomeOf) out.outcomeOf = outcomeOf;
  const valence = oneOf(o, "valence", VALENCES);
  if (valence) out.valence = valence;
  const recursOn = str(o, "recurs_on");
  if (recursOn) out.recursOn = recursOn;
  const tone = oneOf(o, "occasion_tone", OCCASION_TONES);
  if (tone) out.occasionTone = tone;
  const trigger = oneOf(o, "trigger", TRIGGERS);
  if (trigger) out.trigger = trigger;
  if (o.cues !== undefined) out.cues = cues(o);
  if (o.salience !== undefined) {
    if (typeof o.salience !== "number") throw new ValidationError(["salience is a number from 0 to 1"]);
    out.salience = o.salience;
  }
  return out;
}

function matchingNote(notes: readonly ShownNote[], noteId: string | undefined, content: string): ShownNote | undefined {
  if (noteId) {
    const named = notes.find((n) => n.id === noteId);
    if (!named) throw new ValidationError(["note_id is not a note in this review"]);
    return named;
  }
  const text = normalizeNote(content);
  return notes.find((n) => normalizeNote(n.content) === text);
}

function assertPromotion(note: ShownNote, premiseIds: readonly string[], from: readonly RangeMessage[]): void {
  if (premiseIds.includes(note.id)) throw new ValidationError(["a note cannot be its own premise"]);
  if (!premiseIds.length || !from.some((m) => m.role === "user")) throw new ValidationError([NOTE_PROMOTION]);
}

function normalizeNote(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

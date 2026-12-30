import { ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import type { Entry, EntryPatch, NewEntry } from "../core/types.js";
import { jsonList, newId } from "../core/util.js";
import type { Stmt } from "../storage/driver.js";
import { cueList, relativeDateIssue, validatePath, type BatchOp } from "../storage/entries.js";
import {
  emptyGardenPlan,
  GARDEN_ADD_KINDS,
  GARDEN_EDIT_KINDS,
  GARDEN_MAX_OPS,
  GARDEN_SCHEMA,
  GARDENER,
  INSIGHT_DAYS,
  type GardenInput,
  type GardenPlan,
} from "./gardener-schema.js";
import { collectOpIssues, cues, date, list, oneOf, opLabel, parseOutput, str, version } from "./shared.js";

const MAX_DIGEST_CHARS = 2000;
const PATTERN_PREMISES = 3;
const PATTERN_SALIENCE = 0.4;
const LINKED = /^(merged into|contradicted by) (\S+)/;

export async function buildGardenPlan(
  rt: Runtime,
  subject: string | null,
  tz: string,
  input: GardenInput,
  output: unknown,
): Promise<GardenPlan> {
  const plan = emptyGardenPlan();
  const raw = parseOutput(output);
  if (typeof raw === "string") {
    plan.issues.push(raw);
    return plan;
  }
  if (raw.length > GARDEN_MAX_OPS) plan.issues.push(`${raw.length} operations; at most ${GARDEN_MAX_OPS}`);
  const archivedHere = new Set<string>();
  const links: { label: string; target: string }[] = [];
  const replaced = new Set<string>();
  let insights = 0;

  for (const [i, o] of raw.slice(0, GARDEN_MAX_OPS).entries()) {
    const label = opLabel(i, o);
    try {
      if (o.op === "close_signal") {
        if (subject == null) throw new ValidationError(["these rows have no signals"]);
        const key = str(o, "key", true);
        if (plan.keys.has(key)) throw new ValidationError([`${key} is already closed in this run`]);
        const current = await rt.signals.current(subject, key);
        if (!current) throw new ValidationError([`${key} has no value to close`]);
        plan.keys.add(key);
        plan.after.push(...rt.signals.close(current, GARDENER));
        continue;
      }
      if (o.op === "add_journal") {
        plan.after.push(...digest(rt, subject, input, o, replaced));
        plan.digests++;
        continue;
      }
      if (o.op === "add_entry") {
        const op = await addOp(rt, subject, input, o);
        if (op.input.kind === "insight" && ++insights > 1) throw new ValidationError(["at most one insight per run"]);
        plan.ops.push(op);
        plan.labels.push(label);
        continue;
      }
      const id = str(o, "id", true);
      const current = input.shown.get(id);
      if (!current) throw new ValidationError([`${id} is not in your input; only touch rows shown to you`]);
      const expectedVersion = version(o);
      if (o.op === "archive_entry") {
        const reason = str(o, "reason", true).trim();
        const link = LINKED.exec(reason);
        if (link?.[2]) {
          const target = link[2];
          if (target === id) throw new ValidationError(["an entry cannot merge into itself"]);
          const kept = input.shown.get(target);
          if (!kept) throw new ValidationError([`${target} is not an active entry in your input`]);
          if (link[1] === "merged into") assertNothingLost(current, kept);
          links.push({ label, target });
          if (link[1] === "merged into") {
            plan.before.push({
              sql: "UPDATE signals SET source_entry_id = ? WHERE ns = ? AND source_entry_id = ? AND status IN ('provisional', 'active')",
              params: [target, rt.ctx.ns, id],
            });
          }
        }
        archivedHere.add(id);
        plan.ops.push({ op: "archive", id, reason, expectedVersion });
        plan.labels.push(label);
        continue;
      }
      if (o.op === "edit_entry") {
        plan.ops.push({ op: "edit", id, patch: editPatch(o, subject, tz, current), expectedVersion });
        plan.labels.push(label);
        continue;
      }
      throw new ValidationError([
        `unknown op; use one of ${GARDEN_SCHEMA.properties.ops.items.properties.op.enum.join(", ")}`,
      ]);
    } catch (err) {
      collectOpIssues(plan.issues, label, err);
    }
  }
  for (const l of links)
    if (archivedHere.has(l.target)) plan.issues.push(`${l.label}: ${l.target} is archived in this run too`);
  const left = input.journal.filter((j) => !replaced.has(j.id)).map((j) => j.id);
  if (left.length)
    plan.issues.push(
      `journal rows ${left.join(", ")} are older than ${rt.opts.journalDays} days; replace them with a digest`,
    );
  return plan;
}

function assertNothingLost(from: Entry, kept: Entry): void {
  const open = from.kind === "watch" || from.kind === "routine" || from.loopState === "open";
  if (open && kept.kind !== from.kind)
    throw new ValidationError([`${from.id} is an open ${from.kind}; merge ${kept.id} into it, or leave both`]);
  if (from.outcomeOf && kept.outcomeOf !== from.outcomeOf)
    throw new ValidationError([`${from.id} holds an outcome; merge ${kept.id} into it, or leave both`]);
}

function editPatch(o: Record<string, unknown>, subject: string | null, tz: string, current: Entry): EntryPatch {
  const patch: EntryPatch = {};
  const text = str(o, "text");
  if (text !== undefined) patch.content = text.trim();
  const kind = oneOf(o, "kind", GARDEN_EDIT_KINDS);
  if (kind) patch.kind = kind;
  const path = str(o, "path");
  if (path !== undefined) {
    const issues = validatePath(path, subject);
    if (!issues.length && path.startsWith("procedures/")) issues.push("subject facts do not go in procedures/");
    if (!issues.length && path.startsWith("relationship/"))
      issues.push("an agent's relationship file holds its own notes, not facts");
    if (issues.length) throw new ValidationError(issues);
    patch.path = path;
  }
  const confidence = oneOf(o, "confidence", ["high", "medium", "low"] as const);
  if (confidence) patch.confidence = confidence;
  const expires = date(o, "expires_at", tz);
  if (expires) patch.expiresAt = expires;
  if (o.entities !== undefined) patch.entities = list(o, "entities");
  if (o.cues !== undefined) patch.cues = cues(o);
  if (o.premise_ids !== undefined) {
    if (current.basis !== "inferred") throw new ValidationError(["premise_ids belong to inferred entries"]);
    patch.premiseIds = list(o, "premise_ids");
  }
  if (!Object.keys(patch).length) throw new ValidationError(["nothing to change"]);
  return patch;
}

async function addOp(
  rt: Runtime,
  subject: string | null,
  input: GardenInput,
  o: Record<string, unknown>,
): Promise<BatchOp & { op: "add" }> {
  if (subject == null) throw new ValidationError(["these rows belong to no subject; do not add entries"]);
  const kind = oneOf(o, "kind", GARDEN_ADD_KINDS, true);
  const premiseIds = [...new Set(list(o, "premise_ids"))];
  const fromJournal = premiseIds.filter((p) => input.journal.some((j) => j.id === p));
  if (fromJournal.length) throw new ValidationError([`a journal row is not a premise: ${fromJournal.join(", ")}`]);
  const premises: Entry[] = [];
  const missing: string[] = [];
  for (const p of premiseIds) {
    const found = input.shown.get(p);
    if (!found) missing.push(p);
    else premises.push(found);
  }
  if (missing.length) throw new ValidationError([`premises must be entries in your input: ${missing.join(", ")}`]);
  const confidence = oneOf(o, "confidence", ["high", "medium", "low"] as const) ?? "medium";
  const text = str(o, "text", true).trim();
  const relative = relativeDateIssue(text);
  if (relative) throw new ValidationError([relative]);
  const given = o.cues === undefined ? undefined : cues(o);
  const issues: string[] = [];
  const entry: NewEntry = {
    path: `peers/${subject}.md`,
    user: subject,
    content: text,
    kind,
    basis: "inferred",
    premiseIds,
    confidence,
    observedAt: rt.ctx.now().toISOString(),
  };
  if (o.entities !== undefined) entry.entities = list(o, "entities");
  if (kind === "attribute") {
    if (premises.length < PATTERN_PREMISES || premises.some((p) => p.kind !== "episode")) {
      issues.push(`a habit is built on at least ${PATTERN_PREMISES} episodes`);
    }
    if (!given || !cueList(given).length) issues.push("a habit needs cues: when it should come to mind");
    Object.assign(entry, { trigger: "cue", cues: given, salience: PATTERN_SALIENCE });
  } else if (kind === "preference") {
    if (premises.length < PATTERN_PREMISES || premises.some((p) => p.kind !== "episode" || !p.outcomeOf)) {
      issues.push(`a lesson is built on at least ${PATTERN_PREMISES} outcomes (episodes with outcome_of)`);
    }
    if (given) entry.cues = given;
  } else {
    if (!input.insightAllowed) issues.push(`at most one insight per subject every ${INSIGHT_DAYS} days`);
    if (confidence !== "high") issues.push("an insight needs high confidence");
    if (!given || !cueList(given).length) issues.push("an insight needs cues from both premises");
    if ((await threads(rt, premises)) < 2) issues.push("an insight joins premises from at least two different threads");
    Object.assign(entry, { trigger: "cue", cues: given });
  }
  if (issues.length) throw new ValidationError(issues);
  return { op: "add", input: entry };
}

async function threads(rt: Runtime, premises: Entry[]): Promise<number> {
  const seen = new Set<string>();
  for (const p of premises) {
    if (!p.originMsgIds.length) {
      seen.add(`entry:${p.id}`);
      continue;
    }
    const { rows } = await rt.ctx.db.execute(
      "SELECT DISTINCT session_id FROM messages WHERE ns = ? AND id IN (SELECT value FROM json_each(?))",
      [rt.ctx.ns, jsonList(p.originMsgIds)],
    );
    const first = [...rows.map((r) => String(r.session_id))].sort()[0];
    if (!first) seen.add(`entry:${p.id}`);
    else seen.add(`session:${first}`);
  }
  return seen.size;
}

function digest(
  rt: Runtime,
  subject: string | null,
  input: GardenInput,
  o: Record<string, unknown>,
  replaced: Set<string>,
): Stmt[] {
  const type = str(o, "type") ?? "digest";
  if (type !== "digest") throw new ValidationError(["the gardener only writes digests"]);
  const text = str(o, "text", true).trim();
  if (text.length > MAX_DIGEST_CHARS) throw new ValidationError([`a digest is at most ${MAX_DIGEST_CHARS} characters`]);
  const ids = [...new Set(list(o, "replaces"))];
  if (!ids.length) throw new ValidationError(["replaces lists the journal rows the digest stands for"]);
  const rows = ids.map((id) => {
    const j = input.journal.find((x) => x.id === id);
    if (!j) throw new ValidationError([`${id} is not in <journal_to_compact>`]);
    if (replaced.has(id)) throw new ValidationError([`${id} is already replaced by another digest`]);
    return j;
  });
  for (const id of ids) replaced.add(id);
  const { ns } = rt.ctx;
  const at = rt.ctx.now();
  const id = newId("j", at);
  const createdAt =
    rows
      .map((r) => r.createdAt)
      .sort()
      .at(-1) ?? at.toISOString();
  const open = "ns = ? AND archived_at IS NULL AND id IN (SELECT value FROM json_each(?))";
  return [
    {
      sql: "INSERT INTO journal (id, ns, subject, type, content, author, agent_id, created_at) VALUES (?, ?, ?, 'digest', ?, 'gardener', ?, ?)",
      params: [id, ns, subject, text, GARDENER.agentId, createdAt],
    },
    {
      sql: `INSERT INTO cas_guard (ok) SELECT CASE WHEN COUNT(*) = ? THEN 1 ELSE 0 END FROM journal WHERE ${open}`,
      params: [ids.length, ns, jsonList(ids)],
    },
    {
      sql: `UPDATE journal SET archived_at = ?, replaced_by = ? WHERE ${open}`,
      params: [at.toISOString(), id, ns, jsonList(ids)],
    },
  ];
}

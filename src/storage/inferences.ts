import { DECLINED } from "./entries.js";
import { ENTRY_SELECT, rowToEntry } from "./entry-row.js";
import { NotFoundError, ValidationError } from "../core/errors.js";
import type { Runtime } from "../core/runtime.js";
import type { Actor, Entry } from "../core/types.js";

/** Active inferences about `subject`, newest first. Implicit watches have their own controls (§3.7). */
export async function listInferred(rt: Runtime, subject: string, opts: { limit?: number } = {}): Promise<Entry[]> {
  if (!subject) throw new ValidationError(["inferences.list() needs the user"]);
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const { rows } = await rt.ctx.db.execute(
    `SELECT ${ENTRY_SELECT} FROM entries e WHERE e.ns = ? AND e.subject = ? AND e.status = 'active' AND e.basis = 'inferred'
       AND e.kind <> 'watch' ORDER BY e.created_at DESC, e.seq DESC LIMIT ?`,
    [rt.ctx.ns, subject, limit],
  );
  return rows.map(rowToEntry);
}

/** The inference is right: it becomes `explicit`, written by whoever approved it. Premises stay as provenance. */
export async function approveInferred(rt: Runtime, id: string, actor: Actor = { author: "user" }): Promise<Entry> {
  const e = await inferred(rt, id);
  return rt.store.edit(id, { basis: "explicit" }, actor, { expectedVersion: e.version });
}

/** The inference is wrong: archived with the reason `declined`, which blocks the same premises from producing it again. */
export async function declineInferred(rt: Runtime, id: string, actor: Actor = { author: "user" }): Promise<Entry> {
  const e = await inferred(rt, id);
  return rt.store.archive(id, DECLINED, actor, { expectedVersion: e.version });
}

/** The user rejects a candidate rule: archived as `declined`, so it never binds. */
export async function rejectRule(rt: Runtime, id: string): Promise<Entry> {
  const e = await rt.store.get(id);
  if (!e) throw new NotFoundError(`entry ${id}`);
  if (e.kind !== "instruction") throw new ValidationError([`${id} is a ${e.kind}, not a rule`]);
  if (e.status !== "active") throw new ValidationError([`${id} is ${e.status}`]);
  return rt.store.archive(id, DECLINED, { author: "user" }, { expectedVersion: e.version });
}

async function inferred(rt: Runtime, id: string): Promise<Entry> {
  const e = await rt.store.get(id);
  if (!e) throw new NotFoundError(`entry ${id}`);
  if (e.status !== "active") throw new ValidationError([`${id} is ${e.status}`]);
  if (e.basis !== "inferred") throw new ValidationError([`${id} is not an inference`]);
  return e;
}

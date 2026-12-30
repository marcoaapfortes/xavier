import { ValidationError } from "../core/errors.js";
import type { Actor } from "../core/types.js";
import { newId } from "../core/util.js";
import { guard } from "../storage/cas.js";
import type { Stmt } from "../storage/driver.js";
import { mayOverride, type StoreContext } from "../storage/entries.js";
import type { Signal, SignalWriteInput } from "./signals-types.js";

export function buildSignalWrite(
  ctx: StoreContext,
  w: SignalWriteInput,
  current: Signal | null,
): { stmts: Stmt[]; signal: Signal | null } {
  const at = ctx.now().toISOString();
  const same = current !== null && JSON.stringify(current.value) === JSON.stringify(w.value);
  const allowed =
    w.status === "provisional"
      ? current?.author !== "user" && current?.author !== "app"
      : current && mayOverride(w.actor.author, current.author);
  if (current && !same && !allowed) {
    throw new ValidationError([
      `${w.key} was set by ${current.author} to ${JSON.stringify(current.value)}; ${w.actor.author} may not change it (I5). Bring the narrative in line instead.`,
    ]);
  }
  if (same) {
    if (w.status === "provisional") return { stmts: [], signal: current };
    const confirming = current.status === "provisional";
    if (!confirming && current.sourceEntryId === w.sourceEntryId) {
      return {
        stmts: [
          {
            sql: "UPDATE signals SET dirty = 0 WHERE ns = ? AND id = ? AND dirty = 1",
            params: [ctx.ns, current.id],
          },
        ],
        signal: current,
      };
    }
    const next: Signal = {
      ...current,
      status: "active",
      version: current.version + 1,
      confidence: w.confidence ?? current.confidence,
      sourceEntryId: w.sourceEntryId,
      author: confirming ? w.actor.author : current.author,
      agentId: confirming ? (w.actor.agentId ?? null) : current.agentId,
      supersededBy: null,
      validTo: null,
    };
    return {
      stmts: [
        guard("signals", ctx.ns, current.id, current.version),
        {
          sql: `UPDATE signals SET status = 'active', source_entry_id = ?, author = ?, agent_id = ?, version = ?, confidence = ?,
                  superseded_by = NULL, valid_to = NULL, dirty = 0 WHERE ns = ? AND id = ?`,
          params: [next.sourceEntryId, next.author, next.agentId, next.version, next.confidence, ctx.ns, current.id],
        },
        signalSnapshot(ctx, next, w.actor, at),
      ],
      signal: next,
    };
  }
  const signal: Signal = {
    id: newId("s", ctx.now()),
    user: w.user,
    key: w.key,
    value: w.value,
    kind: w.kind ?? "explicit",
    status: w.status,
    confidence: w.confidence ?? null,
    sourceEntryId: w.sourceEntryId,
    author: w.actor.author,
    agentId: w.actor.agentId ?? null,
    version: 1,
    supersededBy: null,
    validFrom: at,
    validTo: null,
  };
  const stmts: Stmt[] = [];
  if (current) {
    stmts.push(guard("signals", ctx.ns, current.id, current.version), {
      sql: "UPDATE signals SET status = 'superseded', superseded_by = ?, valid_to = coalesce(valid_to, ?), version = version + 1 WHERE ns = ? AND id = ?",
      params: [signal.id, at, ctx.ns, current.id],
    });
  }
  stmts.push(
    {
      sql: `INSERT INTO signals (id, ns, subject, key, value_json, kind, confidence, source_entry_id, author, agent_id, version, status, valid_from, dirty)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0)`,
      params: [
        signal.id,
        ctx.ns,
        signal.user,
        signal.key,
        JSON.stringify(signal.value),
        signal.kind,
        signal.confidence,
        signal.sourceEntryId,
        signal.author,
        signal.agentId,
        signal.status,
        at,
      ],
    },
    signalSnapshot(ctx, signal, w.actor, at),
  );
  return { stmts, signal };
}

export function buildSignalClose(ctx: StoreContext, current: Signal, actor: Actor): Stmt[] {
  if (!mayOverride(actor.author, current.author)) {
    throw new ValidationError([`${current.key} was set by ${current.author}; ${actor.author} may not close it (I5)`]);
  }
  const at = ctx.now().toISOString();
  return [
    guard("signals", ctx.ns, current.id, current.version),
    {
      sql: "UPDATE signals SET status = 'superseded', valid_to = ?, version = version + 1 WHERE ns = ? AND id = ?",
      params: [at, ctx.ns, current.id],
    },
  ];
}

function signalSnapshot(ctx: StoreContext, s: Signal, actor: Actor, at: string): Stmt {
  return {
    sql: "INSERT INTO history (ns, table_name, row_id, version, content_json, author, agent_id, created_at) VALUES (?, 'signals', ?, ?, ?, ?, ?, ?)",
    params: [ctx.ns, s.id, s.version, JSON.stringify(s), actor.author, actor.agentId ?? null, at],
  };
}

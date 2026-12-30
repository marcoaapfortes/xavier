import type { SqlDriver } from "../storage/driver.js";
import type { Memory, TickResult } from "../core/memory.js";
import { fromSync } from "./sync.js";

interface DurableObjectStorage {
  sql: {
    exec(sql: string, ...params: unknown[]): { columnNames: string[]; toArray(): Record<string, unknown>[] };
  };
  transactionSync<T>(fn: () => T): T;
  setAlarm(at: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/**
 * `durableObjectSql(ctx.storage)`: memory inside one Durable Object, typically one per
 * user. The storage API is synchronous, so a batch never interleaves with other work.
 */
export function durableObjectSql(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">): SqlDriver {
  return fromSync({
    query(sql, params) {
      const cursor = storage.sql.exec(sql, ...params);
      const rows = cursor.toArray();
      if (cursor.columnNames.length > 0) return { rows, changes: 0 };
      const changes = Number(storage.sql.exec("SELECT changes() AS n").toArray()[0]?.n ?? 0);
      return { rows: null, changes };
    },
    transaction: (fn) => storage.transactionSync(fn),
  });
}

const MIN_ALARM_MS = 60_000;

/**
 * Sets the Durable Object's alarm for when `memory` next has work, or clears it. Call it
 * after anything that may create work (a logged message, a new watch), and from `alarm()`.
 */
export async function arm(
  memory: Memory,
  storage: Pick<DurableObjectStorage, "setAlarm" | "deleteAlarm">,
  opts: { minMs?: number } = {},
): Promise<Date | null> {
  const next = await memory.next();
  if (!next) {
    await storage.deleteAlarm();
    return null;
  }
  const at = new Date(Math.max(next.getTime(), Date.now() + (opts.minMs ?? MIN_ALARM_MS)));
  await storage.setAlarm(at);
  return at;
}

/** The body of a Durable Object's `alarm()` handler: one bounded `tick`, then re-arm. */
export async function alarm(
  memory: Memory,
  storage: Pick<DurableObjectStorage, "setAlarm" | "deleteAlarm">,
  opts: { reviews?: number; gardens?: number; wakeups?: number; minMs?: number } = {},
): Promise<TickResult> {
  try {
    return await memory.tick(opts);
  } finally {
    await arm(memory, storage, opts);
  }
}

import type { Stmt } from "./driver.js";
import { ConflictError } from "../core/errors.js";

/**
 * Inserts 1 into `cas_guard` when the row still has `version`, 0 otherwise. A 0 fails
 * the CHECK and rolls back the whole batch, on D1, libSQL and local SQLite alike (§3.5).
 */
export function guard(table: "entries" | "signals", ns: string, id: string, version: number): Stmt {
  return {
    sql: `INSERT INTO cas_guard (ok) SELECT COUNT(*) FROM ${table} WHERE ns = ? AND id = ? AND version = ?`,
    params: [ns, id, version],
  };
}

/** Ends every guarded batch, so the table is empty again once the batch commits. */
export const CLEAR_GUARDS: Stmt = { sql: "DELETE FROM cas_guard" };

export function isCasConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return err instanceof ConflictError || message.includes("xavier_cas_conflict");
}

const CAS_RETRIES = 3;

/** Runs `attempt` (which must re-read what it depends on), retrying on a CAS conflict. */
export async function withCasRetry<T>(attempt: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (!isCasConflict(err)) throw err;
      if (i >= CAS_RETRIES) throw err instanceof ConflictError ? err : new ConflictError();
    }
  }
}

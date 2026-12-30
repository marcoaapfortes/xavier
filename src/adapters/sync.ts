import { bindable, plainRow, type Row, type SqlDriver, type Stmt } from "../storage/driver.js";

/** What every synchronous SQLite binding (bun:sqlite, better-sqlite3, node:sqlite) can do. */
export interface SyncSqlite {
  /** Returns rows for a statement that produces columns, or null after running it otherwise. */
  query(sql: string, params: unknown[]): { rows: Row[] | null; changes: number };
  /** Runs `fn` inside BEGIN … COMMIT, rolling back if it throws. */
  transaction(fn: () => void): void;
}

/**
 * Wraps a synchronous binding as a SqlDriver. A batch runs to completion without
 * yielding, so no other work can interleave inside it on this connection.
 */
export function fromSync(db: SyncSqlite): SqlDriver {
  return {
    execute(sql, params) {
      try {
        const { rows, changes } = db.query(sql, bindable(params));
        return Promise.resolve({ rows: rows ? rows.map(plainRow) : [], rowsAffected: rows ? 0 : changes });
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
    batch(stmts: Stmt[]) {
      try {
        db.transaction(() => {
          for (const s of stmts) db.query(s.sql, bindable(s.params));
        });
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
}

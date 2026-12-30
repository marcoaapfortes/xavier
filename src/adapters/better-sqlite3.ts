import type { Row, SqlDriver } from "../storage/driver.js";
import { fromSync } from "./sync.js";

interface BetterDatabase {
  prepare(sql: string): {
    reader: boolean;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number };
  };
  transaction(fn: () => void): () => void;
}

/** `betterSqlite(new Database("memory.db"))` */
export function betterSqlite(db: BetterDatabase): SqlDriver {
  return fromSync({
    query(sql, params) {
      const stmt = db.prepare(sql);
      if (stmt.reader) return { rows: stmt.all(...params) as Row[], changes: 0 };
      return { rows: null, changes: stmt.run(...params).changes };
    },
    transaction: (fn) => db.transaction(fn)(),
  });
}

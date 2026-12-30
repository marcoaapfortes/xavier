import type { Row, SqlDriver } from "../storage/driver.js";
import { fromSync } from "./sync.js";

type SqlValue = string | number | bigint | Uint8Array | null;

interface BunDatabase {
  prepare(sql: string): {
    columnNames: string[];
    all(...params: SqlValue[]): unknown[];
    run(...params: SqlValue[]): { changes: number };
  };
  transaction(fn: () => void): () => void;
}

/** `bunSqlite(new Database("memory.db"))` */
export function bunSqlite(db: BunDatabase): SqlDriver {
  return fromSync({
    query(sql, params) {
      const stmt = db.prepare(sql);
      const bound = params as SqlValue[];
      if (stmt.columnNames.length > 0) return { rows: stmt.all(...bound) as Row[], changes: 0 };
      return { rows: null, changes: stmt.run(...bound).changes };
    },
    transaction: (fn) => db.transaction(fn)(),
  });
}

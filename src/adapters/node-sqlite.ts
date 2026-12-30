import type { Row, SqlDriver } from "../storage/driver.js";
import { fromSync } from "./sync.js";

type SqlValue = string | number | bigint | Uint8Array | null;

interface NodeDatabase {
  prepare(sql: string): {
    columns(): unknown[];
    all(...params: SqlValue[]): unknown[];
    run(...params: SqlValue[]): { changes: number | bigint };
  };
  exec(sql: string): void;
}

/** `nodeSqlite(new DatabaseSync("memory.db"))`, no native dependency on Node ≥ 22.16. */
export function nodeSqlite(db: NodeDatabase): SqlDriver {
  return fromSync({
    query(sql, params) {
      const stmt = db.prepare(sql);
      const bound = params as SqlValue[];
      if (stmt.columns().length > 0) return { rows: stmt.all(...bound) as Row[], changes: 0 };
      return { rows: null, changes: Number(stmt.run(...bound).changes) };
    },
    transaction(fn) {
      db.exec("BEGIN");
      try {
        fn();
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  });
}

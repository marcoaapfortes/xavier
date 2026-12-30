import { bindable, plainRow, type Row, type SqlDriver } from "../storage/driver.js";

interface D1Database {
  prepare(sql: string): D1Statement;
  batch(stmts: D1Statement[]): Promise<unknown[]>;
}

interface D1Statement {
  bind(...params: unknown[]): D1Statement;
  all(): Promise<{ results?: Row[]; meta?: { changes?: number } }>;
}

/**
 * `d1(env.DB)`. D1 runs a batch as one transaction, so I11 holds as on any SQLite. Each
 * `execute` is its own round trip, which is why Xavier writes in batches.
 */
export function d1(db: D1Database): SqlDriver {
  return {
    async execute(sql, params) {
      const { results, meta } = await db
        .prepare(sql)
        .bind(...bindable(params))
        .all();
      return { rows: (results ?? []).map(plainRow), rowsAffected: meta?.changes ?? 0 };
    },
    async batch(stmts) {
      if (!stmts.length) return;
      await db.batch(stmts.map((s) => db.prepare(s.sql).bind(...bindable(s.params))));
    },
  };
}

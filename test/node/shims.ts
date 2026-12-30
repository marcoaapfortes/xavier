// Stand-ins for Cloudflare's D1 and Durable Object storage over node:sqlite, so their
// adapters run the same conformance suite. They follow each API's documented semantics.
import { DatabaseSync } from "node:sqlite";

type Row = Record<string, unknown>;

function run(db: DatabaseSync, sql: string, params: unknown[]): { rows: Row[] | null; changes: number } {
  const stmt = db.prepare(sql);
  if (stmt.columns().length > 0) return { rows: stmt.all(...(params as any[])) as Row[], changes: 0 };
  return { rows: null, changes: Number(stmt.run(...(params as any[])).changes) };
}

function atomic<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function fakeD1(db: DatabaseSync) {
  const prepare = (sql: string, params: unknown[] = []) => ({
    sql,
    params,
    bind: (...p: unknown[]) => prepare(sql, p),
    async all() {
      const { rows, changes } = run(db, sql, params);
      return { results: rows ?? [], meta: { changes } };
    },
  });
  return {
    prepare: (sql: string) => prepare(sql),
    async batch(stmts: ReturnType<typeof prepare>[]) {
      return atomic(db, () => stmts.map((s) => run(db, s.sql, s.params)));
    },
  };
}

export function fakeDurableObjectStorage(db: DatabaseSync) {
  let alarm: number | null = null;
  return {
    sql: {
      exec(sql: string, ...params: unknown[]) {
        const stmt = db.prepare(sql);
        const columnNames = stmt.columns().map((c) => c.name);
        const rows = columnNames.length
          ? (stmt.all(...(params as any[])) as Row[])
          : (stmt.run(...(params as any[])), []);
        return { columnNames, toArray: () => rows };
      },
    },
    transactionSync: <T>(fn: () => T) => atomic(db, fn),
    async setAlarm(at: number | Date) {
      alarm = typeof at === "number" ? at : at.getTime();
    },
    async deleteAlarm() {
      alarm = null;
    },
    get alarm() {
      return alarm;
    },
  };
}

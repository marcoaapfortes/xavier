import { bindable, type Row, type SqlDriver, type Stmt } from "../storage/driver.js";

interface PgResult {
  rows: unknown[];
  fields: { name: string; dataTypeID: number }[];
  rowCount?: number | null;
  affectedRows?: number;
}

interface PgQuery {
  query(sql: string, params?: unknown[]): Promise<PgResult>;
}

/** A `pg` or `@neondatabase/serverless` `Pool`, or a `PGlite`. */
export type PgClient = PgQuery &
  (
    | { connect(): Promise<PgQuery & { release(destroy?: boolean): void }> }
    | { transaction(run: (tx: PgQuery) => Promise<void>): Promise<unknown> }
  );

const INT8 = 20;
const NUMERIC = 1700;
const SERIALIZATION_FAILURE = "40001";
const DEADLOCK = "40P01";
const ATTEMPTS = 10;

const TABLES =
  "agents|asides|cas_guard|chapters|entities|entries|erasures|events|forgotten_messages|history|journal|messages|notifications|sessions|signals|subjects|vectors|watch_feedback|watch_state|xavier_meta";

/**
 * `postgres(new Pool({ connectionString }))`, for Postgres 13 or later: Neon, Supabase, RDS
 * or your own. Everything lives in a schema named `xavier`, apart from the app's tables.
 *
 * Xavier's SQL is written once, in the part of SQLite's dialect that needs little
 * translation. A batch is a serializable transaction, run again when Postgres reports that
 * a concurrent one got in its way, so it behaves as it does with SQLite's single writer.
 */
export function postgres(client: PgClient): SqlDriver {
  return {
    dialect: "postgres",
    execute: (sql, params) => run(client, { sql, params }),
    async batch(stmts) {
      if (!stmts.length) return;
      for (let attempt = 1; ; attempt++) {
        try {
          await transact(client, stmts);
          return;
        } catch (err) {
          if (attempt === ATTEMPTS || !isTransient(err)) throw err;
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * 2 ** Math.min(attempt, 5)));
        }
      }
    },
  };
}

async function transact(client: PgClient, stmts: Stmt[]): Promise<void> {
  if ("transaction" in client) {
    await client.transaction(async (tx) => {
      for (const s of stmts) await run(tx, s);
    });
    return;
  }
  const connection = await client.connect();
  let broken = false;
  try {
    await connection.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    for (const s of stmts) await run(connection, s);
    await connection.query("COMMIT");
  } catch (err) {
    await connection.query("ROLLBACK").catch(() => (broken = true));
    throw err;
  } finally {
    connection.release(broken);
  }
}

async function run(client: PgQuery, { sql, params }: Stmt): Promise<{ rows: Row[]; rowsAffected: number }> {
  const values = bindable(params).map((p) => (typeof p === "string" ? p.replaceAll("\0", "") : p));
  const result = await client.query(translate(sql), values);
  const numeric = result.fields.filter((f) => f.dataTypeID === INT8 || f.dataTypeID === NUMERIC).map((f) => f.name);
  const rows = result.rows.map((r) => {
    const row = { ...(r as Row) };
    for (const name of numeric) if (row[name] !== null) row[name] = Number(row[name]);
    return row;
  });
  return { rows, rowsAffected: result.fields.length ? 0 : (result.rowCount ?? result.affectedRows ?? 0) };
}

const translated = new Map<string, string>();
const CACHE_MAX = 1000;

function translate(sql: string): string {
  const known = translated.get(sql);
  if (known !== undefined) return known;
  let n = 0;
  const out = sql
    .split(/('(?:[^']|'')*')/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\?/g, () => `$${++n}`)
            .replace(new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)(\\s+)(${TABLES})\\b`, "g"), "$1$2xavier.$3")
            .replace(/(?<!\.)\bjson_(each|extract)\(/g, "xavier.json_$1(")
            .replace(/\bjson_object\(/g, "json_build_object(")
            .replace(/\binstr\(/g, "strpos(")
            .replace(/\bCROSS JOIN (\S+ \w+) ON\b/g, "JOIN $1 ON"),
    )
    .join("");
  if (translated.size < CACHE_MAX) translated.set(sql, out);
  return out;
}

function isTransient(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === SERIALIZATION_FAILURE || code === DEADLOCK;
}

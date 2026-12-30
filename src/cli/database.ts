import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SqlDriver } from "../storage/driver.js";

export function defaultDatabase(): string {
  return process.env.XAVIER_DB ?? join(homedir(), ".xavier", "memory.db");
}

/**
 * Opens what `$XAVIER_DB` names: a `postgres://` URL (with `pg` installed), a `libsql://`
 * or `https://` one for Turso (with `@libsql/client`), or a file, created when missing.
 */
export async function openDatabase(target: string): Promise<SqlDriver> {
  if (/^postgres(ql)?:/.test(target)) {
    const { Pool } = (await installed("pg", import("pg"))).default;
    const { postgres } = await import("../adapters/postgres.js");
    const pool = new Pool({ connectionString: target, allowExitOnIdle: true });
    pool.on("error", (err) => console.error(`Postgres connection lost: ${err.message}`));
    return postgres(pool);
  }
  if (/^(libsql|https?|wss?):/.test(target)) {
    const { createClient } = await installed("@libsql/client", import("@libsql/client"));
    const { libsql } = await import("../adapters/libsql.js");
    return libsql(
      createClient({ url: target, authToken: process.env.XAVIER_DB_TOKEN ?? process.env.TURSO_AUTH_TOKEN }),
    );
  }
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(target)) {
    throw new Error("the database is a file path, or a postgres://, libsql:// or https:// URL");
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const fresh = !existsSync(target);
  const db = await openFile(target);
  if (fresh && existsSync(target)) chmodSync(target, 0o600);
  return db;
}

async function installed<T>(name: string, module: Promise<T>): Promise<T> {
  try {
    return await module;
  } catch (err) {
    throw new Error(`this database needs the ${name} package: pnpm add ${name}`, { cause: err });
  }
}

async function openFile(file: string): Promise<SqlDriver> {
  if ((process.versions as Record<string, string | undefined>).bun) {
    const { bunSqlite } = await import("../adapters/bun-sqlite.js");
    const bunSqliteModule = "bun:sqlite";
    const { Database } = (await import(bunSqliteModule)) as {
      Database: new (file: string) => Parameters<typeof bunSqlite>[0] & { exec(sql: string): unknown };
    };
    const db = new Database(file);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
    return bunSqlite(db);
  }
  const { DatabaseSync } = await import("node:sqlite");
  const { nodeSqlite } = await import("../adapters/node-sqlite.js");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
  return nodeSqlite(db);
}

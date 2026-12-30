import type { SqlDriver } from "./driver.js";
import { SchemaError } from "../core/errors.js";
import { MIGRATIONS, POSTGRES_MIGRATIONS } from "./migrations.generated.js";
import { splitSql } from "./sql.js";

/** The schema version this build of Xavier knows. */
export const SCHEMA_VERSION = MIGRATIONS.length;

const CREATE_META = "CREATE TABLE IF NOT EXISTS xavier_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";
const CREATE_META_POSTGRES = `DO $$ BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('xavier_meta'));
  CREATE SCHEMA IF NOT EXISTS xavier;
  CREATE TABLE IF NOT EXISTS xavier.xavier_meta (key TEXT COLLATE "C" PRIMARY KEY, value TEXT COLLATE "C" NOT NULL);
END $$`;

export interface MigrateResult {
  from: number;
  to: number;
  applied: string[];
}

export async function schemaVersion(db: SqlDriver): Promise<number> {
  try {
    const { rows } = await db.execute("SELECT value FROM xavier_meta WHERE key = 'schema_version'");
    return rows[0] ? Number(rows[0].value) : 0;
  } catch (err) {
    if (/no such table|relation .* does not exist/i.test(String(err))) return 0;
    throw err;
  }
}

/**
 * Applies pending migrations in order, each as one atomic batch that also records its
 * version in `xavier_meta` (§5). Safe to run from several processes at once: each
 * batch first claims `migration:<name>`, so a second runner's batch fails and rolls back.
 */
export async function migrate(db: SqlDriver, now: () => Date = () => new Date()): Promise<MigrateResult> {
  const from = await schemaVersion(db);
  if (from > SCHEMA_VERSION) throw tooNew(from);
  if (from === SCHEMA_VERSION) return { from, to: from, applied: [] };
  await db.execute(db.dialect === "postgres" ? CREATE_META_POSTGRES : CREATE_META);

  const applied: string[] = [];
  for (const m of db.dialect === "postgres" ? POSTGRES_MIGRATIONS : MIGRATIONS) {
    if (m.version <= from) continue;
    try {
      await db.batch([
        {
          sql: "INSERT INTO xavier_meta (key, value) VALUES (?, ?)",
          params: [`migration:${m.name}`, now().toISOString()],
        },
        ...splitSql(m.sql).map((sql) => ({ sql })),
        {
          sql: "INSERT INTO xavier_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          params: [String(m.version)],
        },
      ]);
      applied.push(m.name);
    } catch (err) {
      if ((await schemaVersion(db)) >= m.version) continue;
      throw err;
    }
  }
  return { from, to: await schemaVersion(db), applied };
}

/** Every migration as one SQL script for an empty database, for hosts that run their own (`wrangler d1 migrations`). */
export function migrationSql(dialect: NonNullable<SqlDriver["dialect"]>): string {
  const [meta, migrations] =
    dialect === "postgres" ? [CREATE_META_POSTGRES, POSTGRES_MIGRATIONS] : [CREATE_META, MIGRATIONS];
  const table = dialect === "postgres" ? "xavier.xavier_meta" : "xavier_meta";
  const names = migrations.map((m) => `('migration:${m.name}', '')`).join(", ");
  return [
    `${meta};`,
    ...migrations.map((m) => m.sql.trim()),
    `INSERT INTO ${table} (key, value) VALUES ${names}, ('schema_version', '${SCHEMA_VERSION}');`,
  ].join("\n\n");
}

/** Refuses to run against a schema this build does not know (§5). */
export async function assertSchema(db: SqlDriver): Promise<void> {
  const v = await schemaVersion(db);
  if (v > SCHEMA_VERSION) throw tooNew(v);
  if (v < SCHEMA_VERSION) {
    throw new SchemaError(
      `database schema is v${v}, this version of Xavier needs v${SCHEMA_VERSION}: run memory.migrate()`,
    );
  }
}

function tooNew(v: number): SchemaError {
  return new SchemaError(
    `database schema is v${v}, newer than this version of Xavier knows (v${SCHEMA_VERSION}); upgrade xavier instead of running an old deploy against it`,
  );
}

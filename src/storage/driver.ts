/**
 * The one storage interface (§5, I10). It matches the libSQL client and D1, so every
 * host adapter is a thin mapping. There are no interactive transactions: any write
 * that spans several statements is a single atomic `batch()`.
 */

export type Row = Record<string, unknown>;

export interface Stmt {
  sql: string;
  params?: unknown[];
}

export interface SqlDriver {
  /** Default: "sqlite". */
  readonly dialect?: "sqlite" | "postgres";
  /** Runs one statement. `rowsAffected` is defined for INSERT/UPDATE/DELETE without RETURNING. */
  execute(sql: string, params?: unknown[]): Promise<{ rows: Row[]; rowsAffected: number }>;
  /** Runs every statement atomically: all of them commit, or none do. */
  batch(stmts: Stmt[]): Promise<void>;
}

/** SQLite has no booleans or undefined. Normalize params the same way for every adapter. */
export function bindable(params: unknown[] | undefined): unknown[] {
  if (!params) return [];
  return params.map((p) => {
    if (p === undefined) return null;
    if (typeof p === "boolean") return p ? 1 : 0;
    return p;
  });
}

/** Copies a driver row into a plain object (some drivers return null-prototype objects). */
export function plainRow(row: unknown): Row {
  return { ...(row as Row) };
}

import { bindable, type Row, type SqlDriver } from "../storage/driver.js";

type SqlValue = string | number | bigint | Uint8Array | null;

interface LibsqlClient {
  execute(stmt: {
    sql: string;
    args: SqlValue[];
  }): Promise<{ columns: string[]; rows: ArrayLike<unknown>[]; rowsAffected: number }>;
  batch(stmts: { sql: string; args: SqlValue[] }[], mode: "write"): Promise<unknown>;
}

/** `libsql(createClient({ url, authToken }))`. A batch in `write` mode is one transaction. */
export function libsql(client: LibsqlClient): SqlDriver {
  return {
    async execute(sql, params) {
      const rs = await client.execute({ sql, args: bindable(params) as SqlValue[] });
      const rows = rs.rows.map((r) => {
        const row: Row = {};
        rs.columns.forEach((c, i) => {
          const v = r[i];
          row[c] = typeof v === "bigint" ? Number(v) : v;
        });
        return row;
      });
      return { rows, rowsAffected: rs.columns.length ? 0 : rs.rowsAffected };
    },
    async batch(stmts) {
      if (!stmts.length) return;
      await client.batch(
        stmts.map((s) => ({ sql: s.sql, args: bindable(s.params) as SqlValue[] })),
        "write",
      );
    },
  };
}

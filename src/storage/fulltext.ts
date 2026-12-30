import type { SqlDriver } from "./driver.js";

export interface FullTextMatch {
  from: string;
  where: string;
  order: string;
  /** Bound before every other parameter of the query. */
  params: string[];
}

/**
 * The parts of a search for any of `words`. SQLite looks them up in an FTS5 table and ranks
 * with BM25. Postgres uses the generated `fts` column, or for `entries_trigram` looks inside
 * the text, and ranks alike: each word found counts for more the fewer of the matches have it.
 */
export function fullTextMatch(
  db: SqlDriver,
  index: "entries_fts" | "entries_trigram" | "journal_fts",
  words: string[],
): FullTextMatch {
  const [table, row] = index === "journal_fts" ? ["journal", "j"] : ["entries", "e"];
  if (db.dialect !== "postgres") {
    return {
      from: `${index} JOIN ${table} ${row} ON ${row}.seq = ${index}.rowid`,
      where: `${index} MATCH ?`,
      order: `bm25(${index})`,
      params: [words.map((w) => `"${w}"`).join(" OR ")],
    };
  }
  const inside = index === "entries_trigram";
  const term = inside ? "xavier.fold(?)" : "phraseto_tsquery('xavier.words', xavier.fold(?))";
  const found = (i: number) => (inside ? `strpos(folded.content, search.w${i}) > 0` : `${row}.fts @@ search.w${i}`);
  const weight = (i: number) => (inside ? `(${found(i)})::int` : `ts_rank(${row}.fts, search.w${i}, 1)`);
  return {
    from: [
      `${table} ${row}`,
      `(SELECT ${words.map((_, i) => `${term} AS w${i}`).join(", ")}) search`,
      ...(inside ? ["LATERAL (SELECT xavier.fold(e.content) AS content) folded"] : []),
    ].join(" CROSS JOIN "),
    where: `(${words.map((_, i) => found(i)).join(" OR ")})`,
    order: `${words
      .map((_, i) => `${weight(i)} * ln(1 + count(*) OVER () / (0.5 + count(*) FILTER (WHERE ${found(i)}) OVER ()))`)
      .join(" + ")} DESC, ${row}.seq`,
    params: words,
  };
}

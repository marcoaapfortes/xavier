/**
 * Splits a migration file into statements for `batch()`. It understands comments,
 * quoted strings and identifiers, and `CREATE TRIGGER … BEGIN … END;` bodies (where
 * `CASE … END` may also appear) and Postgres `$$ … $$` function bodies, which is all a plain-SQL migration needs.
 */
export function splitSql(source: string): string[] {
  const statements: string[] = [];
  let current = "";
  let firstWords: string[] = [];
  let depth = 0;
  let i = 0;

  const isTrigger = () => {
    const w = firstWords.filter((x) => x !== "TEMP" && x !== "TEMPORARY");
    return w[0] === "CREATE" && w[1] === "TRIGGER";
  };

  while (i < source.length) {
    const ch = source.charAt(i);
    const next = source[i + 1];

    if (ch === "-" && next === "-") {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "$" && next === "$") {
      const end = source.indexOf("$$", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      current += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === close) {
          if (close !== "]" && source[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      current += source.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < source.length && /[A-Za-z0-9_]/.test(source.charAt(j))) j++;
      const word = source.slice(i, j);
      const upper = word.toUpperCase();
      if (firstWords.length < 4) firstWords.push(upper);
      if (isTrigger()) {
        if (upper === "BEGIN" || upper === "CASE") depth++;
        else if (upper === "END") depth--;
      }
      current += word;
      i = j;
      continue;
    }
    if (ch === ";" && depth <= 0) {
      const stmt = current.trim();
      if (stmt) statements.push(stmt);
      current = "";
      firstWords = [];
      depth = 0;
      i++;
      continue;
    }
    current += ch;
    i++;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

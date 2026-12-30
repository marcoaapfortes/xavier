import { createClient } from "@libsql/client";
import { libsql } from "../../src/adapters/libsql.js";
import { conformance } from "../conformance.js";

conformance("libsql", (file) => {
  const client = createClient({ url: `file:${file}` });
  return { db: libsql(client), close: () => client.close() };
});

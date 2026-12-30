import { DatabaseSync } from "node:sqlite";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { conformance } from "../conformance.js";

conformance("node:sqlite", (file) => {
  const sqlite = new DatabaseSync(file);
  return { db: nodeSqlite(sqlite), close: () => sqlite.close() };
});

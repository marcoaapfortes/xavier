/// <reference types="bun" />
import { Database } from "bun:sqlite";
import { bunSqlite } from "../../src/adapters/bun-sqlite.js";
import { conformance } from "../conformance.js";

conformance("bun:sqlite", (file) => {
  const sqlite = new Database(file);
  return { db: bunSqlite(sqlite), close: () => sqlite.close() };
});

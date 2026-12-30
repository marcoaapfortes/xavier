import Database from "better-sqlite3";
import { betterSqlite } from "../../src/adapters/better-sqlite3.js";
import { conformance } from "../conformance.js";

conformance("better-sqlite3", (file) => {
  const sqlite = new Database(file);
  return { db: betterSqlite(sqlite), close: () => sqlite.close() };
});

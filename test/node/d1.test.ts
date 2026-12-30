import { DatabaseSync } from "node:sqlite";
import { d1 } from "../../src/adapters/d1.js";
import { conformance } from "../conformance.js";
import { fakeD1 } from "./shims.js";

conformance("d1", (file) => {
  const sqlite = new DatabaseSync(file);
  return { db: d1(fakeD1(sqlite)), close: () => sqlite.close() };
});

import { PGlite } from "@electric-sql/pglite";
import { afterAll } from "vitest";
import { postgres } from "../../src/adapters/postgres.js";
import { conformance } from "../conformance.js";

const idle: PGlite[] = [];
const files = new Map<string, PGlite>();

conformance("postgres", (file) => {
  const kept = file !== ":memory:";
  const client = (kept ? files.get(file) : idle.pop()) ?? new PGlite();
  if (kept) files.set(file, client);
  const ready = kept
    ? Promise.resolve()
    : client.exec("DROP SCHEMA IF EXISTS xavier CASCADE; DROP TABLE IF EXISTS t").then(() => undefined);
  const db = postgres({
    query: (sql, params) => ready.then(() => client.query(sql, params)),
    transaction: (run) => ready.then(() => client.transaction(run)),
  });
  return {
    db,
    close: () => {
      if (!kept) idle.push(client);
    },
  };
});

afterAll(async () => {
  await Promise.all([...idle, ...files.values()].map((client) => client.close()));
});

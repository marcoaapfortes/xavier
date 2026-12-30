import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { alarm, arm, durableObjectSql } from "../../src/adapters/durable-object.js";
import { createMemory, mockModel } from "../../src/index.js";
import { conformance } from "../conformance.js";
import { fakeDurableObjectStorage } from "./shims.js";

conformance("durable-object", (file) => {
  const sqlite = new DatabaseSync(file);
  return { db: durableObjectSql(fakeDurableObjectStorage(sqlite)), close: () => sqlite.close() };
});

describe("durable object alarm", () => {
  it("arms for the next review, runs it on alarm, then clears", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const storage = fakeDurableObjectStorage(sqlite);
    let now = new Date("2026-10-15T09:00:00Z");
    const reviewer = mockModel([{ summary: "Moved to Lisbon.", ops: [] }]);
    const memory = createMemory({
      db: durableObjectSql(storage),
      models: { reviewer },
      now: () => now,
      maintenance: "scheduled",
    });
    await memory.migrate();

    expect(await arm(memory, storage)).toBeNull();
    expect(storage.alarm).toBeNull();

    await memory.sessions.log("s1", { user: "u1", role: "user", content: "I moved to Lisbon." });
    const at = await arm(memory, storage, { minMs: 0 });
    expect(at).not.toBeNull();
    expect(at!.getTime()).toBeGreaterThan(now.getTime());

    now = new Date(at!.getTime() + 1000);
    const result = await alarm(memory, storage, { minMs: 0 });
    expect(result.reviews).toHaveLength(1);
    expect(storage.alarm).toBeNull();
  });
});

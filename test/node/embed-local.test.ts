import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { createMemory } from "../../src/index.js";
import { transformersEmbedder } from "../../src/integrations/transformers.js";

const pipeline = vi.hoisted(() => vi.fn());
vi.mock("@huggingface/transformers", () => ({ pipeline }));

describe('embed: "local"', () => {
  let sqlite: DatabaseSync;
  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    pipeline.mockReset();
  });
  afterEach(() => sqlite.close());

  const setup = async () => {
    const errors: unknown[] = [];
    const memory = createMemory({
      db: nodeSqlite(sqlite),
      maintenance: "scheduled",
      embed: "local",
      onError: (err) => errors.push(err),
    });
    await memory.migrate();
    await memory.facts.add(
      { path: "peers/ana.md", user: "ana", content: "Has a dog", kind: "attribute" },
      { author: "user" },
    );
    return { memory, errors };
  };

  it("stores vectors under the transformers embedder's id, loading the model on first use", async () => {
    const extract = (texts: string[]) =>
      Promise.resolve({ tolist: () => texts.map(() => new Array<number>(384).fill(1)) });
    pipeline.mockResolvedValue(extract);
    const { memory, errors } = await setup();
    expect(pipeline).not.toHaveBeenCalled();
    expect((await memory.tick()).embedded).toBe(1);
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect({ ...sqlite.prepare("SELECT model, dims FROM vectors").get() }).toEqual({
      model: transformersEmbedder().id,
      dims: 384,
    });
    expect(errors).toEqual([]);
  });

  it("reports a model that cannot load and keeps searching without vectors", async () => {
    const missing = new Error("Cannot find package '@huggingface/transformers'");
    pipeline.mockRejectedValue(missing);
    const { memory, errors } = await setup();
    expect(await memory.recall("dog", { user: "ana" })).toMatchObject([{ content: "Has a dog" }]);
    expect((await memory.tick()).embedded).toBe(0);
    expect(errors).toEqual([missing, missing]);
  });
});

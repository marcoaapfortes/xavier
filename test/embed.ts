/** Embeddings (§4.2): background embedding, vector candidates in search, re-embedding, erasure. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { blobBytes, createMemory, quantize, type Actor, type Embedder, type Memory } from "../src/index.js";
import type { Open, Opened } from "./conformance.js";

const USER: Actor = { author: "user" };
const T0 = new Date("2026-10-01T12:00:00.000Z");
const DIMS = 32;

/** Words in the same group share a dimension, so "hound" lands next to "puppy" with no shared letters. */
const GROUPS = [
  ["puppy", "pup", "dog", "hound", "canine"],
  ["car", "vehicle", "automobile", "drives"],
  ["doctor", "physician", "gp"],
  ["jazz", "music", "saxophone"],
];

export function mockEmbedder(
  id = "mock-v1",
  opts: { fail?: boolean; dims?: number } = {},
): Embedder & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    id,
    dims: DIMS,
    calls,
    async embed(texts) {
      calls.push(texts);
      if (opts.fail) throw new Error("embedding service unavailable");
      return texts.map((t) => {
        const v = new Array<number>(DIMS).fill(0);
        for (const w of t.toLowerCase().match(/\p{L}+/gu) ?? []) {
          const g = GROUPS.findIndex((words) => words.includes(w));
          if (g >= 0) v[g]! += 1;
          else v[4 + ([...w].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % (DIMS - 4))]! += 0.2;
        }
        return opts.dims ? v.slice(0, opts.dims) : v;
      });
    },
  };
}

export function embedConformance(name: string, open: Open): void {
  describe(`${name}: embeddings`, () => {
    let h: Opened;
    let memory: Memory;
    let embedder: ReturnType<typeof mockEmbedder>;
    let errors: unknown[];
    const make = (e: Embedder) =>
      createMemory({ db: h.db, now: () => T0, maintenance: "scheduled", embed: e, onError: (err) => errors.push(err) });
    const vectorRows = async () =>
      (await h.db.execute("SELECT entry_id, model, subject, data FROM vectors ORDER BY entry_id, model")).rows.map(
        (r) => ({
          id: String(r.entry_id),
          model: String(r.model),
          user: r.subject,
          bytes: blobBytes(r.data)?.length,
        }),
      );

    beforeEach(async () => {
      h = open(":memory:");
      errors = [];
      embedder = mockEmbedder();
      memory = make(embedder);
      await memory.migrate();
    });
    afterEach(() => h.close());

    const add = (content: string, subject: string | null = "ana") =>
      memory.facts.add(
        {
          path: subject ? `people/${subject}.md` : "topics/office.md",
          user: subject,
          content,
          kind: "attribute",
        } as never,
        USER,
      );

    it("embeds in the background, never on a write, and then finds paraphrases", async () => {
      const pup = await add("Adopted a puppy named Rex");
      await add("Drives a red Fiat");
      await add("Loves jazz on Sundays");
      expect(embedder.calls).toEqual([]);
      expect(await memory.recall("hound", { user: "ana" })).toEqual([]);
      expect((await memory.next())?.getTime()).toBe(T0.getTime());

      expect((await memory.tick()).embedded).toBe(3);
      expect(embedder.calls.at(-1)).toHaveLength(3);
      expect(await vectorRows()).toEqual(
        expect.arrayContaining([{ id: pup.id, model: "mock-v1", user: "ana", bytes: DIMS }]),
      );
      expect(await memory.next()).toBeNull();

      const found = await memory.recall("hound", { user: "ana" });
      expect(found[0]?.id).toBe(pup.id);
      expect((await memory.recall("which vehicle", { user: "ana" }))[0]?.content).toBe("Drives a red Fiat");
      expect((await memory.tick()).embedded).toBe(0);
    });

    it("embeds an edited entry again and drops vectors of entries that left", async () => {
      const pup = await add("Adopted a puppy named Rex");
      const car = await add("Drives a red Fiat");
      await memory.tick();
      await memory.facts.edit(pup.id, { content: "Sold the old bike" }, USER);
      expect((await memory.tick()).embedded).toBe(1);
      expect((await memory.recall("hound", { user: "ana" })).map((r) => r.id)).not.toContain(pup.id);

      await memory.facts.archive(car.id, "moved away", USER);
      expect((await memory.recall("vehicle", { user: "ana" })).map((r) => r.id)).not.toContain(car.id);
      await memory.tick();
      expect((await vectorRows()).map((v) => v.id)).toEqual([pup.id]);
    });

    it("keeps each subject's vectors to itself and shares the shared ones", async () => {
      const ana = await add("Adopted a puppy named Rex", "ana");
      const shared = await add("The office dog is called Biscuit", null);
      await add("Drives a red Fiat", "bo");
      await memory.tick();
      expect((await memory.recall("hound", { user: "ana" })).map((r) => r.id).sort()).toEqual(
        [ana.id, shared.id].sort(),
      );
      const bo = (await memory.recall("hound", { user: "bo" })).map((r) => r.id);
      expect(bo).toContain(shared.id);
      expect(bo).not.toContain(ana.id);
    });

    it("re-embeds everything when the model changes and uses only the current model's vectors", async () => {
      await add("Adopted a puppy named Rex");
      await add("Drives a red Fiat");
      await memory.tick();
      const v2 = mockEmbedder("mock-v2");
      const next = make(v2);
      expect((await next.next())?.getTime()).toBe(T0.getTime());
      expect((await next.recall("hound", { user: "ana" })).length).toBe(0);
      expect((await next.tick()).embedded).toBe(2);
      expect(new Set((await vectorRows()).map((v) => v.model))).toEqual(new Set(["mock-v2"]));
      expect((await next.recall("hound", { user: "ana" }))[0]?.content).toBe("Adopted a puppy named Rex");
    });

    it("forget deletes the vector and nothing of it is found afterwards (I13)", async () => {
      const pup = await add("Adopted a puppy named Rex");
      await memory.tick();
      expect((await memory.recall("hound", { user: "ana" }))[0]?.id).toBe(pup.id);
      await memory.forget(pup.id);
      expect(await vectorRows()).toEqual([]);
      expect(await memory.recall("hound", { user: "ana" })).toEqual([]);

      await add("Adopted a puppy named Rex", "bo");
      await memory.tick();
      await memory.forget({ user: "bo" });
      expect(await vectorRows()).toEqual([]);
    });

    it("searches without vectors when the embedding service fails", async () => {
      await add("Adopted a puppy named Rex");
      const down = make(mockEmbedder("mock-v1", { fail: true }));
      const tick = await down.tick();
      expect(tick.embedded).toBe(0);
      expect(errors).toHaveLength(1);
      expect((await down.recall("puppy", { user: "ana" }))[0]?.content).toBe("Adopted a puppy named Rex");
      expect(errors).toHaveLength(2);

      const wrong = make(mockEmbedder("mock-v1", { dims: 7 }));
      await wrong.tick();
      expect(String(errors.at(-1))).toMatch(/7 dimensions, expected 32/);
    });

    it("embeds after a write with lazy maintenance", async () => {
      const lazy = createMemory({ db: h.db, now: () => T0, embed: embedder });
      const pup = await lazy.facts.add(
        { path: "people/ana.md", user: "ana", content: "Adopted a puppy", kind: "attribute" },
        USER,
      );
      await lazy.idle();
      expect((await vectorRows()).map((v) => v.id)).toEqual([pup.id]);
    });
  });

  describe(`${name}: vector bytes`, () => {
    it("stores unit vectors as signed bytes whose dot product is the cosine", () => {
      const a = quantize([3, 4, 0]);
      expect([...a]).toEqual([76, 102, 0]);
      const b = quantize([4, 3, 0]);
      const dot = a.reduce((s, x, i) => s + x * b[i]!, 0) / 127 ** 2;
      expect(dot).toBeCloseTo(24 / 25, 2);
      expect([...quantize([0, 0])]).toEqual([0, 0]);
    });

    it("reads a BLOB however the driver returns it", () => {
      const bytes = new Uint8Array([1, 255, 128]);
      for (const v of [bytes, bytes.buffer, [1, 255, 128]]) expect([...blobBytes(v)!]).toEqual([1, -1, -128]);
      expect(blobBytes("nope")).toBeNull();
    });
  });
}

/**
 * Conformance for §10 step 4: signals. Typed values derived from entries (I2), provisional
 * values from the lead, confirmation and correction by the reviewer, authority (I5), the
 * query API, `onChange`, `set`, backfill, `subjects.merge` and erasure, on every adapter.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  createMemory,
  mockModel,
  type Actor,
  type Memory,
  type MemoryOptions,
  type MockModel,
  type MockStep,
  type ModelRequest,
  type SignalSchema,
} from "../src/index.js";
import { openChapter } from "../src/storage/chapters.js";
import type { Open, Opened } from "./conformance.js";

const USER: Actor = { author: "user" };
const APP: Actor = { author: "app" };
const T0 = new Date("2026-10-14T21:30:00.000Z");
const MIN = 60_000;
const PEER = { path: "peers/ana.md", user: "ana" } as const;

const SCHEMA: SignalSchema = {
  "dog.breed": ["husky", "malinois", "german_shepherd"],
  "dog.age": "number",
  "budget.max": { type: "number", about: "the most they will spend, in euros" },
};

export function signalsConformance(name: string, open: Open): void {
  let h: Opened;
  let memory: Memory;
  let clock: Date;
  let model: MockModel;
  let changes: [string, string, unknown][];

  const setup = async (
    script: MockStep[] | ((req: ModelRequest, call: number) => unknown) = [],
    opts: Partial<MemoryOptions> = {},
  ) => {
    h = open(":memory:");
    clock = T0;
    changes = [];
    model = mockModel(script);
    memory = createMemory({
      db: h.db,
      now: () => clock,
      maintenance: "scheduled",
      signals: SCHEMA,
      models: { reviewer: model },
      ...opts,
    });
    memory.signals.onChange((subject, key, value) => changes.push([subject, key, value]));
    await memory.migrate();
  };
  const say = async (content: string, role: "user" | "assistant" = "user", subject = "ana", sessionId = "s1") => {
    const r = await memory.sessions.log(sessionId, { role, content, user: subject });
    clock = new Date(clock.getTime() + MIN);
    return r.messageId;
  };
  const writeTool = (subject = "ana") =>
    memory
      .forAgent({ agentId: "lead-1", user: subject, sessionId: "s1" })
      .tools.find((t) => t.name === "memory_write")!;
  const idOf = (out: string) => /\[(e_\w+)\]/.exec(out)![1]!;

  describe(`${name}: signals`, () => {
    afterEach(async () => {
      await memory.idle();
      h.close();
    });

    it("validates the schema and describes it to the models (§2.2)", async () => {
      await setup();
      expect(() => createMemory({ db: h.db, signals: { "Dog Breed": "string" } })).toThrow(ValidationError);
      expect(() => createMemory({ db: h.db, signals: { "dog.size": { type: "huge" as never } } })).toThrow(
        ValidationError,
      );
      const write = writeTool();
      expect(
        (write.parameters as { properties: Record<string, { description?: string }> }).properties.signals?.description,
      ).toContain("dog.breed (one of husky, malinois, german_shepherd)");
      const plain = createMemory({ db: h.db });
      const tool = plain.forAgent({ agentId: "x", user: "ana" }).tools.find((t) => t.name === "memory_write")!;
      expect((tool.parameters as { properties: Record<string, unknown> }).properties.signals).toBeUndefined();
    });

    it("lets the lead set provisional values with the fact, usable this turn (§2.2)", async () => {
      await setup();
      await say("We just got a German Shepherd, she's 2");
      const out = await writeTool().execute({
        text: "Has a German Shepherd, 2 years old",
        signals: { "dog.breed": "German Shepherd", "dog.age": "2" },
      });
      const id = idOf(out);
      expect(await memory.signals.get("ana")).toEqual({ "dog.breed": "german_shepherd", "dog.age": 2 });
      expect(await memory.signals.get("ana", { includeProvisional: false })).toEqual({});
      const [age] = await memory.signals.list("ana", { key: "dog.age" });
      expect(age).toMatchObject({
        status: "provisional",
        author: "lead",
        agentId: "lead-1",
        sourceEntryId: id,
        kind: "explicit",
      });
      expect(changes.sort()).toEqual([
        ["ana", "dog.age", 2],
        ["ana", "dog.breed", "german_shepherd"],
      ]);

      // A bad value saves nothing, not even the fact (one batch).
      expect(await writeTool().execute({ text: "Has a poodle", signals: { "dog.breed": "poodle" } })).toMatch(
        /^Not saved: dog\.breed is one of/,
      );
      expect(await writeTool().execute({ text: "Budget is huge", signals: { "budget.min": 3 } })).toMatch(
        /not a declared signal/,
      );
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM entries")).rows[0]!.n).toBe(1);
      expect((await memory.explain(id)).signals.map((s) => s.key).sort()).toEqual(["dog.age", "dog.breed"]);
      expect((await memory.explain(id)).text).toContain("dog.age = 2 (provisional, by lead (lead-1))");
    });

    it("has the reviewer confirm, correct and extract values, and follows the entries (§2.2, I2)", async () => {
      const ids: Record<string, string> = {};
      await setup([
        () => ({
          ops: [
            { op: "set_signal", id: ids.dog, key: "dog.breed", value: "malinois" },
            { op: "set_signal", id: ids.dog, key: "dog.age", value: 2 },
          ],
        }),
        () => ({
          ops: [
            {
              op: "supersede_entry",
              id: ids.dog,
              version: 1,
              text: "Has a Malinois named Rex, now 3",
              from: ["m1"],
              signals: { "dog.breed": "malinois", "dog.age": 3 },
            },
            {
              op: "add_entry",
              text: "Wants to spend at most 300 euros on a crate",
              kind: "preference",
              from: ["m1"],
              signals: { "budget.max": 300 },
            },
          ],
        }),
      ]);
      await say("We got Rex, a Malinois. He's 2.");
      ids.dog = idOf(
        await writeTool().execute({ text: "Has a Malinois named Rex", signals: { "dog.breed": "husky" } }),
      );
      await memory.review("s1");
      expect(await memory.signals.get("ana", { includeProvisional: false })).toEqual({
        "dog.breed": "malinois",
        "dog.age": 2,
      });
      const breed = await memory.signals.list("ana", { all: true, key: "dog.breed" });
      expect(breed.map((s) => [s.value, s.status, s.author])).toEqual([
        ["malinois", "active", "reviewer"],
        ["husky", "superseded", "lead"],
      ]);
      expect(breed[1]!.supersededBy).toBe(breed[0]!.id);

      changes = [];
      await say("Rex turned 3. Crate budget is 300.");
      await memory.review("s1");
      const now = await memory.signals.list("ana");
      const newDog = now.find((s) => s.key === "dog.age")!.sourceEntryId;
      expect(newDog).not.toBe(ids.dog);
      // The same breed, restated by the entry that replaced its source, stays current.
      expect(now.map((s) => [s.key, s.value, s.status, s.sourceEntryId === newDog])).toEqual([
        ["budget.max", 300, "active", false],
        ["dog.age", 3, "active", true],
        ["dog.breed", "malinois", "active", true],
      ]);
      expect(changes.sort()).toEqual([
        ["ana", "budget.max", 300],
        ["ana", "dog.age", 3],
      ]);
      expect(model.calls[1]!.messages[0]!.content).toContain('- dog.breed = "malinois" (active, from');

      // Archiving the source closes its values in the same statement.
      changes = [];
      await memory.facts.archive(newDog, "they gave Rex away", USER);
      expect(await memory.signals.get("ana")).toEqual({ "budget.max": 300 });
      expect(changes.sort()).toEqual([
        ["ana", "dog.age", null],
        ["ana", "dog.breed", null],
      ]);
    });

    it("marks values whose entry was edited for the reviewer to check", async () => {
      await setup([{ ops: [] }]);
      await say("Rex is a Husky");
      const id = idOf(await writeTool().execute({ text: "Has a Husky named Rex", signals: { "dog.breed": "husky" } }));
      await memory.facts.edit(id, { content: "Has a Malinois named Rex" }, USER);
      await memory.review("s1");
      expect(model.calls[0]!.messages[0]!.content).toContain("its entry was edited, check it");
    });

    it("keeps what the user set above every model (I5), with a note for the narrative", async () => {
      await setup([() => ({ ops: [{ op: "set_signal", id: dog, key: "dog.breed", value: "husky" }] }), { ops: [] }]);
      const dog = (await memory.facts.add({ ...PEER, content: "Has a dog named Rex", kind: "attribute" }, APP)).id;
      await expect(memory.signals.set("ana", "dog.breed", "husky")).rejects.toThrow(/needs sourceEntryId/);
      await expect(memory.signals.set("ana", "dog.breed", "poodle", { sourceEntryId: dog })).rejects.toThrow(
        ValidationError,
      );
      const s = await memory.signals.set("ana", "dog.breed", "Malinois", { sourceEntryId: dog });
      expect(s).toMatchObject({
        value: "malinois",
        status: "active",
        author: "user",
        confidence: 1,
        sourceEntryId: dog,
      });
      await memory.signals.set("ana", "dog.breed", "german_shepherd");
      const { rows } = await h.db.execute("SELECT content, author FROM journal WHERE type = 'note' ORDER BY seq");
      expect(rows.map((r) => r.content)).toEqual([
        `User set dog.breed to "malinois"; entry ${dog} may need to match.`,
        `User set dog.breed to "german_shepherd" (was "malinois"); entry ${dog} may need to match.`,
      ]);

      // The reviewer may not override it; the lead may not either, even provisionally.
      await say("It's a husky actually");
      await memory.review("s1");
      expect(String(model.calls[1]!.messages.at(-1)!.content)).toMatch(/set by user/);
      expect(await writeTool().execute({ text: "Rex is a husky", signals: { "dog.breed": "husky" } })).toMatch(
        /set by user/,
      );
      expect(await memory.signals.get("ana")).toEqual({ "dog.breed": "german_shepherd" });
    });

    it("answers which subjects match, provisional values included unless asked (§2.2)", async () => {
      await setup();
      for (const [subject, breed, by] of [
        ["ana", "husky", USER],
        ["bia", "husky", null],
        ["caio", "malinois", USER],
      ] as const) {
        const e = await memory.facts.add(
          { path: `peers/${subject}.md`, user: subject, content: `Has a ${breed}`, kind: "attribute" },
          USER,
        );
        if (by) await memory.signals.set(subject, "dog.breed", breed, { sourceEntryId: e.id });
        else {
          await memory.sessions.log("s2", { role: "user", content: "We have a husky", user: subject });
          await memory
            .forAgent({ agentId: "lead", user: subject, sessionId: "s2" })
            .tools.find((t) => t.name === "memory_write")!
            .execute({ text: "Owns a husky", signals: { "dog.breed": "husky" } });
        }
      }
      expect(await memory.signals.query({ "dog.breed": "husky" })).toEqual(["ana", "bia"]);
      expect(await memory.signals.query({ "dog.breed": "husky" }, { includeProvisional: false })).toEqual(["ana"]);
      expect(await memory.signals.query({ "dog.breed": ["Husky", "malinois"] })).toEqual(["ana", "bia", "caio"]);
      await expect(memory.signals.query({ "dog.breed": "poodle" })).rejects.toThrow(ValidationError);
      await expect(memory.signals.query({})).rejects.toThrow(ValidationError);
    });

    it("shows values in the memory block only when asked (§4.1)", async () => {
      await setup();
      await say("Rex is a husky");
      await writeTool().execute({ text: "Has a husky named Rex", signals: { "dog.breed": "husky" } });
      expect(await memory.prompt({ user: "ana" })).not.toContain("## App values");
      expect(await memory.prompt({ user: "ana", includeSignals: true })).toContain(
        '## App values\n- dog.breed: "husky" (not yet checked)',
      );
    });

    it("writes provisional values from post-turn capture (§3.1)", async () => {
      const postTurn = mockModel([
        { ops: [{ op: "add_entry", text: "Has a 4-year-old husky", signals: { "dog.breed": "husky", "dog.age": 4 } }] },
      ]);
      await setup([], { capture: "post-turn", models: { postTurn } });
      await say("My husky is 4");
      await say("Lovely!", "assistant");
      await memory.idle();
      expect(postTurn.calls[0]!.system).toContain("- dog.breed: one of husky, malinois, german_shepherd");
      expect(await memory.signals.list("ana")).toMatchObject([
        { key: "dog.age", value: 4, status: "provisional", author: "lead" },
        { key: "dog.breed", value: "husky", status: "provisional", author: "lead" },
      ]);
    });

    it("forgets values with the entry that justified them (I13)", async () => {
      await setup();
      await say("Rex is a husky");
      const id = idOf(await writeTool().execute({ text: "Has a husky named Rex", signals: { "dog.breed": "husky" } }));
      await memory.forget(id);
      expect(await memory.signals.list("ana", { all: true })).toEqual([]);
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM history WHERE table_name = 'signals'")).rows[0]!.n).toBe(0);
    });

    it("closes keys the app stops declaring when it migrates (§2.2)", async () => {
      await setup();
      const e = await memory.facts.add({ ...PEER, content: "Budget is 300 euros", kind: "attribute" }, USER);
      await memory.signals.set("ana", "budget.max", 300, { sourceEntryId: e.id });
      const next = createMemory({ db: h.db, now: () => clock, signals: { "dog.breed": ["husky"] } });
      await next.migrate();
      expect(await next.signals.get("ana")).toEqual({});
      expect((await next.signals.list("ana", { all: true }))[0]).toMatchObject({
        key: "budget.max",
        status: "superseded",
      });
      // An app that declares nothing at all leaves them alone.
      const none = createMemory({ db: h.db, now: () => clock });
      await none.migrate();
    });

    it("backfills a key added later from entries alone, with a cursor (§2.2)", async () => {
      const gardener = mockModel((req) => {
        const m = /\[(e_\w+)\] Has a (\w+)/.exec(req.messages[0]!.content);
        return m ? { value: m[2], entry: m[1], kind: "explicit", confidence: "high" } : { value: null, entry: null };
      });
      await setup([], { models: { gardener } });
      for (const [subject, text] of [
        ["ana", "Has a husky"],
        ["bia", "Likes long walks"],
        ["caio", "Has a malinois"],
        ["dani", "Has a poodle"],
      ]) {
        await memory.facts.add({ path: `peers/${subject}.md`, user: subject, content: text!, kind: "attribute" }, USER);
      }
      expect(await memory.signals.backfill("dog.breed", { limit: 2 })).toEqual({
        subjects: 2,
        written: 1,
        done: false,
      });
      expect(await memory.signals.backfill("dog.breed", { limit: 5 })).toEqual({ subjects: 2, written: 1, done: true });
      expect(gardener.calls).toHaveLength(4);
      expect(gardener.calls[0]!.system).toContain("dog.breed: one of husky, malinois, german_shepherd");
      expect(await memory.signals.query({ "dog.breed": ["husky", "malinois"] }, { includeProvisional: false })).toEqual(
        ["ana", "caio"],
      );
      expect((await memory.signals.list("caio"))[0]).toMatchObject({
        author: "gardener",
        confidence: 0.9,
        kind: "explicit",
      });
      await expect(memory.signals.backfill("dog.color")).rejects.toThrow(ValidationError);
    });

    it("merges an anonymous subject into a registered one in one batch (§8)", async () => {
      await setup([], { attention: "personal" });
      await memory.users.set("anon", { timezone: "Europe/Lisbon" });
      await say("I have a husky", "user", "anon", "a1");
      const dup = idOf(
        await writeTool("anon").execute({ text: "Has a husky", signals: { "dog.breed": "husky", "dog.age": 1 } }),
      );
      await memory.facts.add(
        { path: "peers/anon.md", user: "anon", content: "Lives in Lisbon", kind: "attribute" },
        USER,
      );
      await memory.events.log("anon", { type: "viewed", data: { item: "crate" } });
      const kept = await memory.facts.add({ ...PEER, content: "Has a husky", kind: "attribute" }, USER);
      await memory.signals.set("ana", "dog.breed", "malinois", { sourceEntryId: kept.id });
      // Both sides have an open chapter; the merge keeps exactly one current.
      const ctx = { db: h.db, ns: "default", now: () => clock };
      await openChapter(ctx, "anon", "the move", USER);
      await openChapter(ctx, "ana", "the new job", USER);

      changes = [];
      expect(await memory.users.merge("anon", "ana")).toEqual({ entries: 2, signalsClosed: 1 });
      const { rows } = await h.db.execute("SELECT content, subject, path, status FROM entries ORDER BY seq");
      expect(rows).toEqual([
        { content: "Has a husky", subject: "ana", path: "peers/ana.md", status: "archived" },
        { content: "Lives in Lisbon", subject: "ana", path: "peers/ana.md", status: "active" },
        { content: "Has a husky", subject: "ana", path: "peers/ana.md", status: "active" },
      ]);
      // The user's value wins over the lead's; the age moved and now rests on the kept twin.
      expect(await memory.signals.get("ana")).toEqual({ "dog.breed": "malinois", "dog.age": 1 });
      expect((await memory.signals.list("ana", { key: "dog.age" }))[0]!.sourceEntryId).toBe(kept.id);
      expect(await memory.signals.get("anon")).toEqual({});
      expect(changes.sort()).toEqual([
        ["ana", "dog.age", 1],
        ["anon", "dog.age", null],
        ["anon", "dog.breed", null],
      ]);
      expect(await memory.users.get("anon")).toMatchObject({ mergedInto: "ana" });
      expect((await memory.users.get("ana")).timezone).toBe("Europe/Lisbon");
      expect((await h.db.execute("SELECT subject FROM events")).rows).toEqual([{ subject: "ana" }]);
      expect((await h.db.execute("SELECT subject FROM sessions")).rows).toEqual([{ subject: "ana" }]);
      const chapters = await h.db.execute("SELECT subject, label, ended_at FROM chapters");
      expect(
        Object.fromEntries(chapters.rows.map((c) => [c.label, { user: c.subject, current: c.ended_at == null }])),
      ).toEqual({
        "the move": { user: "ana", current: false },
        "the new job": { user: "ana", current: true },
      });
      expect((await memory.explain(dup)).entry.status).toBe("archived");

      // Later writes for the old id land on the new one.
      const r = await memory.sessions.log(null, { role: "user", content: "Back again", user: "anon" });
      expect(r.user).toBe("ana");
      expect((await memory.events.log("anon", { type: "viewed" })).id).toBeTruthy();
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM events WHERE subject = 'anon'")).rows[0]!.n).toBe(0);
      await expect(memory.users.merge("anon", "ana")).rejects.toThrow(/already merged/);
      await expect(memory.users.merge("ana", "ana")).rejects.toThrow(ValidationError);
    });
  });
}

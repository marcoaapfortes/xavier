/** Display-ready data (§5.4) and the scheduling calls `tick` and `next` (§3.7). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError, createMemory, mockModel, type Actor, type Memory } from "../src/index.js";
import type { Open, Opened } from "./conformance.js";

const USER: Actor = { author: "user" };
const LEAD: Actor = { author: "lead", agentId: "lead-1" };
const T0 = new Date("2026-10-01T12:00:00.000Z");

export function dataConformance(name: string, open: Open): void {
  describe(`${name}: data`, () => {
    let h: Opened;
    let memory: Memory;
    let clock: Date;
    beforeEach(async () => {
      h = open(":memory:");
      clock = T0;
      memory = createMemory({ db: h.db, now: () => clock, maintenance: "scheduled" });
      await memory.migrate();
      await memory.users.set("ana", { timezone: "Europe/Lisbon" });
    });
    afterEach(() => h.close());

    it("browses entries as items, newest first, with cursor pages and filters", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        clock = new Date(T0.getTime() + i * 1000);
        ids.push(
          (
            await memory.facts.add(
              { path: "people/ana.md", user: "ana", content: `Fact number ${i}`, kind: "attribute" },
              LEAD,
            )
          ).id,
        );
      }
      const dog = await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Has a dog named Rex", kind: "relationship" },
        USER,
      );
      const { entry: husky } = await memory.facts.replace(dog.id, { content: "Has a Husky named Bo" }, USER);

      const first = await memory.browse({ user: "ana", limit: 3 });
      expect(first.items.map((i) => i.text)).toEqual(["Has a Husky named Bo", "Has a dog named Rex", "Fact number 4"]);
      expect(first.items[0]!.links.supersedes).toEqual([dog.id]);
      expect(first.items[1]!).toMatchObject({ status: "superseded", links: { supersededBy: husky.id } });
      expect(first.items[0]!.timezone).toBe("Europe/Lisbon");
      const second = await memory.browse({ user: "ana", limit: 3, cursor: first.cursor });
      expect(second.items.map((i) => i.id)).toEqual([ids[3], ids[2], ids[1]]);
      const third = await memory.browse({ user: "ana", limit: 3, cursor: second.cursor });
      expect(third).toEqual({ items: [expect.objectContaining({ id: ids[0] })], cursor: null });

      expect((await memory.browse({ user: "ana", status: "active", author: "user" })).items.map((i) => i.text)).toEqual(
        ["Has a Husky named Bo"],
      );
      expect((await memory.browse({ query: "HUSKY" })).items).toHaveLength(1);
      await expect(memory.browse({ kind: "nope" as never })).rejects.toThrow(ValidationError);
      await expect(memory.browse({ cursor: "abc" })).rejects.toThrow(ValidationError);
    });

    it("lists subjects with counts and counts a dashboard's numbers", async () => {
      await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Lives in Porto", kind: "attribute" },
        USER,
      );
      await memory.facts.add(
        {
          path: "people/ana.md",
          user: "ana",
          content: "Call the bank",
          kind: "commitment",
          ownerParty: "user",
        } as never,
        USER,
      );
      clock = new Date(T0.getTime() + 60_000);
      await memory.facts.add({ path: "people/bo.md", user: "bo", content: "Plays chess", kind: "attribute" }, USER);

      const subjects = await memory.users.list();
      expect(subjects.items.map((s) => [s.id, s.entries])).toEqual([
        ["ana", 2],
        ["bo", 1],
      ]);
      expect(subjects.items[0]!.timezone).toBe("Europe/Lisbon");
      expect((await memory.users.list({ query: "AN" })).items.map((s) => s.id)).toEqual(["ana"]);
      const paged = await memory.users.list({ limit: 1 });
      expect((await memory.users.list({ limit: 1, cursor: paged.cursor })).items.map((s) => s.id)).toEqual(["bo"]);

      const ana = await memory.stats({ user: "ana" });
      expect(ana).toMatchObject({
        user: "ana",
        openCommitments: 1,
        pendingInferences: 0,
        activeWatches: 0,
        quarantinedSessions: 0,
      });
      expect(ana.entries.byKind).toEqual({ attribute: 1, commitment: 1 });
      expect((await memory.stats()).entries.byStatus).toEqual({ active: 3 });
    });

    it("exports the subject's Markdown view, file by file", async () => {
      await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Lives in Porto", kind: "attribute" },
        USER,
      );
      await memory.facts.add(
        { path: "topics/chess.md", user: "ana", content: "Learning the Sicilian", kind: "goal" },
        USER,
      );
      expect(await memory.paths("ana")).toEqual(["people/ana.md", "topics/chess.md"]);
      const files = await memory.export({ user: "ana" });
      expect(files.map((f) => f.path)).toEqual(["people/ana.md", "topics/chess.md"]);
      expect(files[0]!.content).toContain("Lives in Porto");
      expect(files[0]!.content).toBe(await memory.read("people/ana.md", { user: "ana" }));
    });

    it("ticks reviews, gardens and jobs, and says when the next tick has work", async () => {
      const reviewer = mockModel([{ summary: "- Talked about Porto", ops: [] }]);
      const gardener = mockModel([{ ops: [] }]);
      memory = createMemory({ db: h.db, now: () => clock, maintenance: "scheduled", models: { reviewer, gardener } });
      expect(await memory.next()).toBeNull();

      await memory.sessions.log("s1", { user: "ana", role: "user", content: "I moved to Porto last week." });
      const due = await memory.next();
      expect(due!.getTime()).toBeGreaterThan(clock.getTime());
      expect((await memory.tick()).reviews).toEqual([]);

      clock = new Date(due!.getTime() + 1000);
      const tick = await memory.tick();
      expect(tick.reviews).toHaveLength(1);
      expect(tick.tasks).toMatchObject({ fired: 0 });

      await memory.facts.add(
        { path: "people/ana.md", user: "ana", content: "Lives in Porto", kind: "attribute" },
        LEAD,
      );
      const garden = await memory.next();
      expect(garden!.getTime()).toBe(clock.getTime() + 3_600_000);
      clock = new Date(garden!.getTime());
      expect((await memory.tick()).tidies).toHaveLength(1);
      expect(gardener.calls).toHaveLength(1);
    });
  });
}

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemory, type Memory, type Notification } from "../src/index.js";
import type { Open, Opened } from "./conformance.js";

const HOUR = 3_600_000;
const USER = { author: "user" } as const;

export function sharedMemoryConformance(name: string, open: Open): void {
  describe(`${name}: shared memory`, () => {
    let h: Opened;
    let now: Date;
    let memory: Memory;
    let sent: Notification[];
    const connect = () => createMemory({ db: h.db, maintenance: "scheduled", now: () => now });
    const advance = (ms: number) => {
      now = new Date(now.getTime() + ms);
    };
    beforeEach(async () => {
      h = open(":memory:");
      now = new Date("2026-10-14T21:30:00Z");
      sent = [];
      memory = connect();
      await memory.users.set("ana", { timezone: "America/Sao_Paulo" });
    });
    afterEach(() => h.close());

    const queue = async (destinations: string[], urgent = false) => {
      memory.onTaskDue(({ job }) => Promise.resolve({ status: "fired", message: job.text }));
      for (const [i, deliverTo] of destinations.entries()) {
        await memory.tasks.create(
          "ana",
          {
            text: `Parcel ${i}`,
            deliverTo,
            deadlineAt: urgent ? "2026-10-15T04:00:00Z" : undefined,
          },
          { actor: USER },
        );
      }
      advance(urgent ? 4 * HOUR : HOUR);
      await memory.tasks.run();
      memory.onNotification((n) => void sent.push(n));
    };

    it("discards embeddings returned after a forget", async () => {
      const entry = await memory.facts.add(
        {
          path: "peers/ana.md",
          user: "ana",
          kind: "attribute",
          content: "Loves climbing",
        },
        USER,
      );
      const worker = createMemory({
        db: h.db,
        maintenance: "scheduled",
        now: () => now,
        embed: {
          id: "test",
          dims: 1,
          async embed() {
            await memory.forget(entry.id);
            return [[1]];
          },
        },
      });
      await worker.tick({ embeds: 1 });
      expect((await h.db.execute("SELECT entry_id FROM vectors")).rows).toEqual([]);
    });

    it("keeps a digest in its destination and defers the other channel", async () => {
      await queue(["a", "a", "b", "c", "b"]);
      await memory.notifications.deliver();
      expect(sent).toHaveLength(3);
      expect(sent[2]?.deliverTo).toBe("b");
      expect(sent[2]?.items?.map((i) => i.message).sort()).toEqual(["Parcel 2", "Parcel 4"]);
      advance(24 * HOUR);
      await memory.notifications.deliver();
      expect(sent[3]).toMatchObject({ deliverTo: "c", message: "Parcel 3" });
    });

    it("only sends a digest once when workers race", async () => {
      await queue(["a", "a", "a", "a", "a"]);
      const other = connect();
      await other.users.get("ana");
      other.onNotification((n) => void sent.push(n));
      await Promise.all([memory.notifications.deliver(), other.notifications.deliver()]);
      expect(sent.filter((n) => n.kind === "digest")).toHaveLength(1);
      expect(sent).toHaveLength(3);
    });

    it("rejects an expired worker after another worker claims the job", async () => {
      const job = await memory.tasks.create("ana", { text: "Parcel arrival" }, { actor: USER });
      advance(HOUR);
      const [old] = await memory.tasks.claimDue();
      if (!old) throw new Error("Missing first claim");
      advance(11 * 60_000);
      await expect(memory.tasks.complete(job.id, { status: "no_change" }, old.leaseToken)).rejects.toThrow(/lease/);
      const other = connect();
      const [current] = await other.tasks.claimDue();
      if (!current) throw new Error("Missing second claim");
      await expect(
        memory.tasks.complete(job.id, { status: "fired", message: "stale" }, old.leaseToken),
      ).rejects.toThrow(/lease/);
      await expect(other.tasks.complete(job.id, { status: "no_change" }, current.leaseToken)).resolves.toMatchObject({
        checks: 1,
      });
      expect(await memory.notifications.list("ana")).toEqual([]);
    });

    it("checks lease ownership again when committing a result", async () => {
      const job = await memory.tasks.create("ana", { text: "Parcel arrival" }, { actor: USER });
      advance(HOUR);
      const [claim] = await memory.tasks.claimDue();
      if (!claim) throw new Error("Missing claim");
      const worker = createMemory({
        db: h.db,
        maintenance: "scheduled",
        now: () => now,
        availability: () => {
          advance(11 * 60_000);
          return Promise.resolve(null);
        },
      });
      await expect(
        worker.tasks.complete(job.id, { status: "fired", message: "late" }, claim.leaseToken),
      ).rejects.toThrow(/lease/);
      expect(await memory.notifications.list("ana")).toEqual([]);
      expect((await memory.tasks.get(job.id))?.checks).toBe(0);
    });

    it("counts a critical send while its handler is still running", async () => {
      await queue(["a", "a"], true);
      const other = connect();
      other.onNotification((n) => void sent.push(n));
      memory.onNotification(async (n) => {
        sent.push(n);
        await other.notifications.deliver();
      });
      await memory.notifications.deliver();
      expect(sent.map((n) => n.critical)).toEqual([true]);
    });

    it("reserves only one critical slot for two queued deadlines", async () => {
      await queue(["a", "a"], true);
      await memory.notifications.deliver();
      expect(sent.map((n) => n.critical)).toEqual([true]);
      advance(11 * HOUR);
      await memory.notifications.deliver();
      expect(sent.map((n) => n.critical)).toEqual([true, false]);
    });
  });
}

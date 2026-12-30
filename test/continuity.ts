/**
 * Conformance for §10 step 4d: continuity (§3.9). Open threads offered once, outcomes
 * paired with the decisions they resolve, occasions with tones, and the insight limits.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemory,
  mockModel,
  ValidationError,
  type Actor,
  type Memory,
  type MockModel,
  type MockStep,
  type MemoryOptions,
} from "../src/index.js";
import type { Open, Opened } from "./conformance.js";

const USER: Actor = { author: "user" };
const APP: Actor = { author: "app" };
const T0 = new Date("2026-10-14T21:30:00.000Z"); // Wednesday 18:30 in São Paulo
const MIN = 60_000;
const DAY = 86_400_000;
const PEER = { path: "peers/ana.md", user: "ana" } as const;
const summary = { op: "add_journal", type: "session_summary", text: "- talked" };

export function continuityConformance(name: string, open: Open): void {
  let h: Opened;
  let memory: Memory;
  let clock: Date;
  let model: MockModel;

  const setup = async (script: MockStep[] = [], opts: Partial<MemoryOptions> = {}) => {
    h = open(":memory:");
    clock = T0;
    model = mockModel(script);
    memory = createMemory({
      db: h.db,
      now: () => clock,
      maintenance: "scheduled",
      models: { reviewer: model },
      ...opts,
    });
    await memory.migrate();
    await memory.users.set("ana", { timezone: "America/Sao_Paulo" });
  };
  const say = async (content: string, role: "user" | "assistant" = "user", sessionId = "s1") => {
    const r = await memory.sessions.log(sessionId, { role, content, user: "ana" });
    clock = new Date(clock.getTime() + MIN);
    return r.messageId;
  };
  const block = async () => {
    const text = await memory.prompt({ user: "ana" });
    await memory.idle();
    return text;
  };
  const threads = async () =>
    (
      await h.db.execute(
        "SELECT id, content, expires_at, offered_at, archived_at, closed_reason FROM journal WHERE type = 'open_thread'",
      )
    ).rows;

  describe(`${name}: continuity`, () => {
    afterEach(async () => {
      await memory.idle();
      h.close();
    });

    it("offers an open thread once, after the conversation paused, never in the middle of it (§3.9.2)", async () => {
      await setup([
        {
          ops: [
            {
              op: "add_journal",
              type: "open_thread",
              text: "Halfway through comparing the two flats in Porto; rent left to check",
            },
            summary,
          ],
        },
      ]);
      await say("Let's compare the two flats in Porto.");
      await say("Sure: the first is bigger, the second closer to work.", "assistant");
      await memory.review("s1");
      const [t] = await threads();
      expect(t).toMatchObject({ offered_at: null, archived_at: null });
      expect(Date.parse(String(t!.expires_at)) - clock.getTime()).toBe(14 * DAY);

      // Still talking: the thread is not offered back into its own conversation.
      expect(await block()).not.toContain("## Last time");

      clock = new Date(clock.getTime() + 2 * 60 * MIN);
      const first = await block();
      expect(first).toContain(
        "## Last time\n- Halfway through comparing the two flats in Porto; rent left to check (2026-10-14).",
      );
      expect((await threads())[0]!.offered_at).toBe(clock.toISOString());
      expect(await block()).not.toContain("## Last time");
    });

    it("lets a thread lapse after its expiry, and keeps it out of search (§3.9.2)", async () => {
      await setup([
        {
          ops: [
            { op: "add_journal", type: "open_thread", text: "Drafting the cover letter for the Lisbon job" },
            summary,
          ],
        },
      ]);
      await say("Help me draft a cover letter for the Lisbon job.");
      await memory.review("s1");
      expect((await memory.recall("cover letter Lisbon", { user: "ana" })).map((r) => r.source)).toContain("journal");
      clock = new Date(clock.getTime() + 15 * DAY);
      expect(await block()).not.toContain("## Last time");
      expect((await memory.recall("cover letter Lisbon", { user: "ana" })).map((r) => r.source)).not.toContain(
        "journal",
      );
    });

    it("shows open threads to the next review, which closes the one the user declined (§3.9.2)", async () => {
      let threadId = "";
      await setup([
        { ops: [{ op: "add_journal", type: "open_thread", text: "Was picking a gift for Joana's birthday" }, summary] },
        () => ({ ops: [{ op: "close_thread", id: threadId, reason: "declined" }, summary] }),
        () => ({ ops: [{ op: "close_thread", id: threadId, reason: "finished" }, summary] }),
        () => ({ ops: [summary] }),
      ]);
      await say("Help me pick a gift for Joana.");
      await memory.review("s1");
      threadId = String((await threads())[0]!.id);

      clock = new Date(clock.getTime() + DAY);
      await say("No, forget the gift, I already bought one.", "user", "s2");
      expect(await memory.review("s2")).toMatchObject({ status: "ok" });
      expect(model.calls[1]!.messages[0]!.content).toContain(
        `<open_threads>\n[${threadId}] 2026-10-14 18:31 Wed: Was picking a gift for Joana's birthday\n</open_threads>`,
      );
      expect((await threads())[0]).toMatchObject({ closed_reason: "declined", archived_at: clock.toISOString() });
      expect(await block()).not.toContain("## Last time");

      // A closed thread cannot be closed again: the run is repaired without it.
      await say("Thanks!", "user", "s3");
      expect(await memory.review("s3")).toMatchObject({ status: "ok" });
      expect(model.calls[3]!.messages[2]!.content).toContain(`no open thread ${threadId}`);
      expect((await threads())[0]).toMatchObject({ closed_reason: "declined" });
    });

    it("takes at most one open thread per review, of at most 200 characters", async () => {
      await setup(
        [
          {
            ops: [
              { op: "add_journal", type: "open_thread", text: "One" },
              { op: "add_journal", type: "open_thread", text: "x".repeat(201) },
              summary,
            ],
          },
          { ops: [{ op: "add_journal", type: "open_thread", text: "Was going to call the vet tomorrow" }, summary] },
        ],
        { onError: () => {} },
      );
      await say("hi");
      expect(await memory.review("s1")).toMatchObject({ status: "failed" });
      expect(model.calls[1]!.messages[2]!.content).toContain("op 2 (add_journal): one open_thread per review");
      expect(String(model.calls[1]!.messages[2]!.content)).not.toContain("op 1");
      expect(await threads()).toEqual([]);
    });

    it("pairs an outcome with the recommendation it resolves in search (§3.9.3)", async () => {
      await setup();
      const rec = await memory.facts.add(
        { ...PEER, content: "Was recommended the size M harness for Rex", kind: "episode" },
        APP,
      );
      clock = new Date(clock.getTime() + 3 * DAY);
      const outcome = await memory.facts.add(
        {
          ...PEER,
          content: "The size M harness was too small for Rex",
          kind: "episode",
          outcomeOf: rec.id,
          valence: "bad",
        },
        APP,
      );
      const found = await memory.recall("harness for Rex", { user: "ana" });
      const byId = Object.fromEntries(found.map((r) => [r.id, r.context ?? ""]));
      expect(byId[rec.id]).toContain("outcome (bad, 2026-10-17): The size M harness was too small for Rex");
      expect(byId[outcome.id]).toContain("outcome of: Was recommended the size M harness for Rex (2026-10-14)");

      await expect(
        memory.facts.add({ ...PEER, content: "It went well", kind: "episode", outcomeOf: rec.id }, APP),
      ).rejects.toThrow(/valence/);
      await expect(
        memory.facts.add(
          { ...PEER, content: "Likes harnesses", kind: "preference", outcomeOf: rec.id, valence: "good" },
          APP,
        ),
      ).rejects.toThrow(/episode/);
      await expect(
        memory.facts.add(
          {
            path: "peers/bo.md",
            user: "bo",
            content: "Bo's went fine",
            kind: "episode",
            outcomeOf: rec.id,
            valence: "good",
          },
          APP,
        ),
      ).rejects.toThrow(/outcome_of/);
    });

    it("lets the reviewer write an outcome and an occasion", async () => {
      let recId = "";
      await setup([
        () => ({
          ops: [
            {
              op: "add_entry",
              text: "The size M harness was too small for Rex",
              kind: "episode",
              from: ["m1"],
              outcome_of: recId,
              valence: "bad",
            },
            {
              op: "add_entry",
              text: "Rex's birthday is October 17",
              kind: "attribute",
              from: ["m1"],
              recurs_on: "10-17",
              occasion_tone: "celebrate",
            },
            summary,
          ],
        }),
      ]);
      recId = (
        await memory.facts.add({ ...PEER, content: "Was recommended the size M harness for Rex", kind: "episode" }, APP)
      ).id;
      await say("The M harness was too small for Rex. His birthday is on the 17th, by the way!");
      expect(await memory.review("s1")).toMatchObject({ status: "ok", written: 2 });
      expect(model.calls[0]!.messages[0]!.content).toMatch(
        /episode[^:\n]*: Was recommended the size M harness for Rex/,
      );
      const { rows } = await h.db.execute(
        "SELECT outcome_of, valence, recurs_on, occasion_tone FROM entries WHERE author = 'reviewer' ORDER BY seq",
      );
      expect(rows.map((r) => ({ ...r }))).toEqual([
        { outcome_of: recId, valence: "bad", recurs_on: null, occasion_tone: null },
        { outcome_of: null, valence: null, recurs_on: "10-17", occasion_tone: "celebrate" },
      ]);
    });

    it("brings up celebrate dates within a week, keeps quiet ones for occasions(), and never the hard ones (§3.9.5)", async () => {
      await setup();
      const bday = await memory.facts.add(
        {
          ...PEER,
          content: "Rex's birthday is October 17",
          kind: "attribute",
          recursOn: "10-17",
          occasionTone: "celebrate",
        },
        USER,
      );
      const anniversary = await memory.facts.add(
        { ...PEER, content: "Wedding anniversary is October 20", kind: "attribute", recursOn: "10-20" },
        USER,
      );
      await memory.facts.add(
        {
          ...PEER,
          content: "Her father died on October 18",
          kind: "episode",
          recursOn: "10-18",
          occasionTone: "never",
        },
        USER,
      );
      await memory.facts.add(
        {
          ...PEER,
          content: "Mum's birthday is December 2",
          kind: "attribute",
          recursOn: "12-02",
          occasionTone: "celebrate",
        },
        USER,
      );
      expect(anniversary.occasionTone).toBe("quiet");

      const text = await block();
      expect(text).toContain(
        `## Coming up\n- Rex's birthday is October 17 (Saturday 2026-10-17, in 3 days) [${bday.id}]`,
      );
      expect(text).not.toContain("anniversary is October 20 (");
      expect(text).not.toContain("died");
      expect(text).not.toContain("December 2 (");

      const soon = await memory.upcoming("ana", { days: 10 });
      expect(soon.map((o) => [o.entry.content, o.date, o.days])).toEqual([
        ["Rex's birthday is October 17", "2026-10-17", 3],
        ["Wedding anniversary is October 20", "2026-10-20", 6],
      ]);
      expect((await memory.upcoming("ana", { days: 10, tones: ["never"] })).map((o) => o.date)).toEqual(["2026-10-18"]);
      expect((await memory.upcoming("ana", { days: 60 })).map((o) => o.days)).toEqual([3, 6, 49]);
      await expect(memory.upcoming("ana", { tones: ["loud" as never] })).rejects.toThrow(ValidationError);
    });

    it("rolls a date that has passed to next year, and February 29 to the 28th outside leap years", async () => {
      await setup();
      await memory.facts.add(
        { ...PEER, content: "Leap-day birthday", kind: "attribute", recursOn: "02-29", occasionTone: "celebrate" },
        USER,
      );
      await memory.facts.add(
        { ...PEER, content: "Adopted Rex on October 1", kind: "episode", recursOn: "10-01" },
        USER,
      );
      const all = await memory.upcoming("ana", { days: 366 });
      expect(all.map((o) => o.date)).toEqual(["2027-02-28", "2027-10-01"]);
      expect(all[1]!.days).toBe(352);

      await expect(
        memory.facts.add({ ...PEER, content: "x", kind: "attribute", recursOn: "13-01" }, USER),
      ).rejects.toThrow(/recurs_on/);
      await expect(
        memory.facts.add({ ...PEER, content: "x", kind: "attribute", recursOn: "02-30" }, USER),
      ).rejects.toThrow(/recurs_on/);
      await expect(
        memory.facts.add({ ...PEER, content: "x", kind: "attribute", occasionTone: "celebrate" }, USER),
      ).rejects.toThrow(/recurs_on/);
    });

    it("keeps insights to two premises or more, and never on another insight (§3.9.6)", async () => {
      await setup();
      const move = await memory.facts.add({ ...PEER, content: "Moving to Berlin in March", kind: "attribute" }, USER);
      const pickup = await memory.facts.add(
        { ...PEER, content: "Puppy pickup is on March 10", kind: "commitment", loopState: "open" },
        USER,
      );
      const inferred = { ...PEER, kind: "insight", basis: "inferred" } as const;
      await expect(
        memory.facts.add({ ...inferred, content: "The move may clash", premiseIds: [move.id] }, APP),
      ).rejects.toThrow(/two premises/);
      const insight = await memory.facts.add(
        { ...inferred, content: "The Berlin move overlaps the puppy pickup", premiseIds: [move.id, pickup.id] },
        APP,
      );
      await expect(
        memory.facts.add({ ...inferred, content: "March will be hectic", premiseIds: [insight.id, move.id] }, APP),
      ).rejects.toThrow(/insight/);
    });
  });
}

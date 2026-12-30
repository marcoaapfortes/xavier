/**
 * Conformance for §10 step 4c: associative recall (§3.8). Cues on open loops, the
 * per-turn association check with priming and inhibition, asides and bundling.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemory,
  ValidationError,
  type Actor,
  type Entry,
  type Memory,
  type MemoryOptions,
  type NewEntry,
} from "../src/index.js";
import type { Open, Opened } from "./conformance.js";

const APP: Actor = { author: "app" };
const USER: Actor = { author: "user" };
const T0 = new Date("2026-10-14T12:00:00.000Z");
const MIN = 60_000;
const PEER = { path: "peers/ana.md", user: "ana" } as const;

export function associationConformance(name: string, open: Open): void {
  let h: Opened;
  let memory: Memory;
  let clock: Date;

  const setup = async (opts: Partial<MemoryOptions> = {}) => {
    h = open(":memory:");
    clock = T0;
    memory = createMemory({ db: h.db, now: () => clock, maintenance: "scheduled", ...opts });
    await memory.migrate();
  };
  const say = async (content: string, sessionId = "s1") => {
    const r = await memory.sessions.log(sessionId, { role: "user", content, user: "ana" });
    clock = new Date(clock.getTime() + MIN);
    return r.messageId;
  };
  /** One turn as the AI SDK middleware runs it: the message is logged, then the block is built. */
  const turn = async (content: string, sessionId = "s1") => {
    await say(content, sessionId);
    const text = (await memory.promptParts({ user: "ana", message: content })).memory;
    await memory.idle();
    return /<aside>[\s\S]*?<\/aside>/.exec(text)?.[0] ?? null;
  };
  const loop = async (content: string, cues: NewEntry["cues"], extra: Partial<NewEntry> = {}): Promise<Entry> => {
    const origin = await say(`(noted: ${content})`, "s0");
    return memory.facts.add(
      {
        ...PEER,
        content,
        kind: "commitment",
        loopState: "open",
        trigger: "cue",
        cues,
        basis: "inferred",
        originMsgIds: [origin],
        ...extra,
      },
      APP,
    );
  };
  const shirt = () =>
    loop(
      "Coffee-stained white shirt is in the bathroom; needs washing",
      {
        activities: ["laundry", "washing clothes"],
        places: ["bathroom"],
        objects: ["shirt"],
      },
      { salience: 0.4 },
    );
  /** A habit with a baseline, built the way the gardener builds one (§3.8). */
  const habit = async (dates: string[], content = "Buys dog food about every four weeks"): Promise<Entry> => {
    const ids: string[] = [];
    for (const d of dates) {
      const e = await memory.facts.add(
        { ...PEER, content: `Bought dog food on ${d}`, kind: "episode", observedAt: `${d}T12:00:00.000Z` },
        APP,
      );
      ids.push(e.id);
    }
    return memory.facts.add(
      {
        ...PEER,
        content,
        kind: "attribute",
        basis: "inferred",
        trigger: "cue",
        premiseIds: ids,
        cues: { objects: ["dog food", "kibble"] },
      },
      APP,
    );
  };

  describe(`${name}: association`, () => {
    afterEach(async () => {
      await memory.idle();
      h.close();
    });

    it("brings back an open loop the message cues, as data for this turn only (§3.8)", async () => {
      await setup();
      const e = await shirt();
      expect(e).toMatchObject({ trigger: "cue", basis: "inferred", premiseIds: [] });
      expect(await turn("What's the weather like today?")).toBeNull();
      expect(await turn("Doing LAUNDRY now, so boring")).toBe(
        `<aside>Related open item (not asked about): Coffee-stained white shirt is in the bathroom; needs washing [${e.id}]. Mention it briefly only if it fits naturally.</aside>`,
      );
      // Never twice in one session, and not at the next turn either.
      expect(await turn("ok laundry is done")).toBeNull();
      const { rows } = await h.db.execute("SELECT entry_id, entry_version, session_id FROM asides");
      expect(rows.map((r) => ({ ...r }))).toEqual([{ entry_id: e.id, entry_version: 1, session_id: "s1" }]);
    });

    it("keeps to one aside per five turns (§3.8 inhibition)", async () => {
      await setup();
      await shirt();
      const vet = await loop(
        "Promised to book Rex's vet check-up",
        { places: ["vet"], objects: ["rex"] },
        { salience: 0.6 },
      );
      expect(await turn("doing laundry")).not.toBeNull();
      expect(await turn("rex is sleeping")).toBeNull();
      await turn("hm");
      await turn("ok");
      expect(await turn("rex again")).toBeNull();
      expect(await turn("rex rex")).toContain(vet.id);
    });

    it("stops offering an item shown twice without anything changing, until it changes", async () => {
      await setup();
      const e = await shirt();
      expect(await turn("laundry day", "a")).toContain(e.id);
      expect(await turn("laundry day", "b")).toBeNull(); // the budget
      for (let i = 0; i < 4; i++) await turn("hi", "b");
      expect(await turn("laundry again", "b")).toContain(e.id);
      for (let i = 0; i < 5; i++) await turn("hi", "c");
      expect(await turn("laundry", "c")).toBeNull();
      await memory.facts.edit(e.id, { salience: 0.5 }, APP);
      expect(await turn("laundry", "c")).toContain(e.id);
    });

    it("stays quiet at a hard moment, in this message or the turns just before (§3.8)", async () => {
      await setup();
      await shirt();
      expect(await turn("My grandmother died this morning, I'm doing laundry to keep busy")).toBeNull();
      expect(await turn("doing laundry now")).toBeNull();
      await turn("thanks");
      await turn("ok");
      expect(await turn("laundry")).not.toBeNull();
    });

    it("keeps chores and journal rows that share a word out of prefetch in a hard moment, not facts (§3.8)", async () => {
      await setup({ recall: "prefetch" });
      await loop("Garden fence still needs painting", { objects: ["fence"] }, { salience: 0.5 });
      await memory.note("Joked about the garden gnome", { user: "ana" });
      await memory.facts.add(
        { ...PEER, path: "topics/garden.md", content: "Grandmother planted the garden", kind: "attribute" },
        APP,
      );
      const block = async (message: string) => {
        const text = (await memory.promptParts({ user: "ana", message })).memory;
        await memory.idle();
        return text;
      };
      const usual = await block("Off to the garden");
      for (const t of ["fence", "gnome", "planted"]) expect(usual).toContain(t);
      const hard = await block("My grandmother died. I'm sitting in the garden");
      expect(hard).toContain("Grandmother planted the garden");
      expect(hard).not.toMatch(/fence|gnome/);
    });

    it("marks a never date in the profile, so it is known but not raised (§3.9.5)", async () => {
      await setup();
      await memory.facts.add(
        { ...PEER, content: "Lost her uncle on May 4", kind: "attribute", recursOn: "05-04", occasionTone: "never" },
        APP,
      );
      const text = (await memory.promptParts({ user: "ana" })).memory;
      expect(text).toContain("Lost her uncle on May 4 (a hard date: never bring it up yourself)");
    });

    it("holds every aside back while the reviewer's session tone is sensitive (§3.8)", async () => {
      await setup();
      const e = await shirt();
      await say("hello");
      await h.db.execute("UPDATE sessions SET tone = 'sensitive' WHERE session_id = 's1'");
      expect(await turn("doing laundry")).toBeNull();
      await h.db.execute("UPDATE sessions SET tone = NULL WHERE session_id = 's1'");
      expect(await turn("doing laundry")).toContain(e.id);
    });

    it("offers the agent's unresolved question once, last, inside the aside budget (§3.9.2)", async () => {
      await setup();
      const write = memory
        .forAgent({ agentId: "lead-1", user: "ana", sessionId: "s1" })
        .tools.find((t) => t.name === "memory_write")!;
      const out = await write.execute({ text: "What 'the usual thing' at the bakery is", thread: true });
      const id = /\[(j_\w+)\]/.exec(out)![1]!;
      const e = await shirt();

      // A cue match wins; the question waits for the budget.
      expect(await turn("doing laundry")).toContain(e.id);
      expect(await turn("hm")).toBeNull();
      expect(await turn("ok")).toBeNull();
      expect(await turn("sure")).toBeNull();
      expect(await turn("fine")).toBeNull();
      const aside = await turn("so anyway");
      expect(aside).toBe(
        `<aside>A question you saved but never asked (not a fact): What 'the usual thing' at the bakery is [${id}]. Ask it only if it fits naturally.</aside>`,
      );
      const row = (await h.db.execute("SELECT holder, offered_at FROM journal WHERE id = ?", [id])).rows[0]!;
      expect(String(row.holder)).toBe("agent");
      expect(row.offered_at).not.toBeNull();
      expect(await turn("anyway")).toBeNull();
    });

    it("sends the agent's question as an aside while a user thread still comes back as Last time (§3.9.2)", async () => {
      await setup();
      const write = memory
        .forAgent({ agentId: "lead-1", user: "ana", sessionId: "s1" })
        .tools.find((t) => t.name === "memory_write")!;
      await write.execute({ text: "What 'the usual thing' at the bakery is", thread: true });
      await h.db.execute(
        "INSERT INTO journal (id, ns, subject, type, content, author, created_at) VALUES ('j_user', 'default', 'ana', 'open_thread', 'Halfway through John''s proposal', 'reviewer', ?)",
        [clock.toISOString()],
      );
      await say("I'm back", "s2");
      const block = (await memory.promptParts({ user: "ana", message: "I'm back" })).memory;
      await memory.idle();
      expect(block).toContain("## Last time");
      expect(block).toContain("Halfway through John's proposal");
      expect(/## Last time\n- [^\n]+/.exec(block)?.[0]).not.toContain("usual thing");
      expect(block).toContain("A question you saved but never asked");
      expect(block).toContain("the usual thing");
    });

    it("bundles what is open for an activity the user is starting; one item otherwise", async () => {
      await setup();
      const rx = await loop(
        "Prescription is ready at the pharmacy",
        { places: ["pharmacy"], objects: ["prescription"] },
        { salience: 0.7 },
      );
      const sun = await loop(
        "Wanted to buy sunscreen",
        { places: ["pharmacy", "supermarket"], objects: ["sunscreen"] },
        { salience: 0.5 },
      );
      await loop("Return the library book", { places: ["library"] });
      expect(await turn("Heading to the pharmacy now", "a")).toBe(
        [
          "<aside>While they are at it, related open items (not asked about):",
          `- Prescription is ready at the pharmacy [${rx.id}]`,
          `- Wanted to buy sunscreen [${sun.id}]`,
          "Mention them briefly, together, only if it fits naturally.</aside>",
        ].join("\n"),
      );
      for (let i = 0; i < 5; i++) await turn("hi", "b");
      expect(await turn("The pharmacy near me closed down", "b")).toBe(
        `<aside>Related open item (not asked about): Prescription is ready at the pharmacy [${rx.id}]. Mention it briefly only if it fits naturally.</aside>`,
      );
    });

    it("primes items the conversation is already near, and skips what they bring up themselves", async () => {
      await setup();
      const invoice = await loop(
        "Wants to ask John about the invoice",
        { people: ["john"], objects: ["invoice"] },
        { salience: 0.3 },
      );
      const drill = await loop(
        "Has to give Marta her drill back",
        { people: ["marta"], objects: ["drill"] },
        { salience: 0.9 },
      );
      expect(await turn("John called", "a")).toBeNull(); // 0.5 × 0.3 is under the threshold
      expect(await turn("Talking to John later", "a")).toContain(invoice.id); // primed by the turn before
      for (let i = 0; i < 5; i++) await turn("hi", "b");
      expect(await turn("I need to give Marta her drill back", "c")).toBeNull(); // the item itself: people and objects
      for (let i = 0; i < 5; i++) await turn("hi", "c");
      expect(await turn("seeing marta tonight", "c")).toBeNull();
      for (let i = 0; i < 5; i++) await turn("hi", "d");
      expect(await turn("seeing marta tonight", "d")).toContain(drill.id);
    });

    it("counts a word listed under two cue types once, not as the item itself", async () => {
      await setup();
      const bike = await loop(
        "Bike needs a new chain before the next ride",
        { activities: ["cycling"], objects: ["cycling", "bike"] },
        { salience: 0.4 },
      );
      expect(await turn("Cycling season is here", "a")).toContain(bike.id);
      for (let i = 0; i < 5; i++) await turn("hi", "b");
      expect(await turn("Cycling on that bike again", "b")).toBeNull();
    });

    it("does not read a finished conversation as this one when the new message is not logged yet", async () => {
      await setup();
      await say("The bike chain snapped on my ride home", "a");
      const bike = await memory.facts.add(
        {
          ...PEER,
          content: "Bike needs a new chain",
          kind: "commitment",
          trigger: "cue",
          cues: { activities: ["ride"], objects: ["bike"] },
          salience: 0.5,
        },
        APP,
      );
      const block = async () => (await memory.promptParts({ user: "ana", message: "Time for a ride" })).memory;
      expect(await block()).not.toContain("<aside>");
      clock = new Date(clock.getTime() + 31 * MIN);
      expect(await block()).toContain(
        `<aside>Related open item (not asked about): Bike needs a new chain [${bike.id}]`,
      );
      await memory.idle();
    });

    it("ignores loops that are closed, expired or without cues, and can be turned off", async () => {
      await setup();
      const done = await loop("Water the plants", { objects: ["plants"] }, { salience: 0.9 });
      await memory.facts.edit(done.id, { loopState: "done" }, APP);
      await memory.facts.add(
        { ...PEER, content: "Loves plants", kind: "preference", cues: { objects: ["plants"] } },
        APP,
      );
      expect(await turn("buying plants today")).toBeNull();
      h.close();

      await setup({ asides: false });
      await shirt();
      expect(await turn("laundry")).toBeNull();
    });

    it("validates cues, triggers and salience; a latent loop is inferred from the messages it cites", async () => {
      await setup();
      const add = (extra: Partial<NewEntry>) =>
        memory.facts.add({ ...PEER, content: "x", kind: "commitment", loopState: "open", ...extra }, APP);
      await expect(add({ trigger: "cue" })).rejects.toThrow(/cue trigger needs cues/);
      await expect(add({ cues: { smells: ["coffee"] } as never })).rejects.toThrow(/unknown cue type: smells/);
      await expect(add({ cues: { objects: "shirt" } as never })).rejects.toThrow(/cues.objects is a list/);
      await expect(add({ salience: 2 })).rejects.toThrow(/salience/);
      await expect(add({ trigger: "soon" as never })).rejects.toThrow(/unknown trigger/);
      await expect(add({ trigger: "cue", cues: { objects: ["shirt"] }, basis: "inferred" })).rejects.toThrow(
        ValidationError,
      );
      const e = await add({ cues: { objects: ["  White Shirt ", "white shirt"], people: [] } });
      expect(e.cues).toEqual({ objects: ["white shirt"] });
    });

    it("brings a cued note back once, and an open loop wins when both match", async () => {
      await setup();
      const write = memory
        .forAgent({ agentId: "lead-1", user: "ana", sessionId: "s0" })
        .tools.find((t) => t.name === "memory_write")!;
      const noted = await write.execute({
        text: "Paused before answering about his sister",
        note: true,
        cues: { people: ["Sister"] },
      });
      const id = /\[(j_\w+)\]/.exec(noted)![1]!;
      expect(await write.execute({ text: "nope", note: true, cues: { smells: ["x"] } })).toMatch(
        /unknown cue type: smells/,
      );
      expect(await turn("What's for dinner?")).toBeNull();
      expect(await turn("How is your sister doing?")).toBe(
        `<aside>A detail noticed earlier (not a fact, not asked about): Paused before answering about his sister [${id}]. Mention it in a few words only if it fits naturally.</aside>`,
      );
      expect(await turn("Your sister again")).toBeNull();

      const e = await shirt();
      const laundry = await write.execute({
        text: "Folded the towels without being asked",
        note: true,
        cues: { activities: ["laundry"] },
      });
      const noteId = /\[(j_\w+)\]/.exec(laundry)![1]!;
      for (let i = 0; i < 5; i++) await turn("hi", "b");
      const aside = await turn("doing laundry", "b");
      expect(aside).toContain(e.id);
      expect(aside).not.toContain(noteId);
    });

    it("offers a due habit as a break in personal mode, and only then (§3.8)", async () => {
      const dates = ["2026-08-20", "2026-09-17", "2026-10-14"];
      await setup({ attention: "personal" });
      const e = await habit(dates);
      clock = new Date("2026-11-25T14:00:00.000Z"); // 42 days after the last one: due
      expect(await turn("What's the weather like?")).toBe(
        `<aside>One of their habits has not happened when it usually does (not asked about): Buys dog food about every four weeks [${e.id}] — usually about every 28 days, last on 2026-10-14, 42 days ago. Ask about it in a few words only if it fits naturally; do not assume the reason.</aside>`,
      );
      // Offered once in the session, like every aside, and recorded as one.
      expect(await turn("nice day")).toBeNull();
      const { rows } = await h.db.execute("SELECT entry_id, entry_version, session_id FROM asides");
      expect(rows.map((r) => ({ ...r }))).toEqual([{ entry_id: e.id, entry_version: 1, session_id: "s1" }]);
      h.close();

      // A ledger-style memory says nothing: the same habit and turn give no aside.
      await setup();
      await habit(dates);
      clock = new Date("2026-11-25T14:00:00.000Z");
      expect(await turn("What's the weather like?")).toBeNull();
      h.close();

      // A rule of their own silences the break too (I19).
      await setup({ attention: "personal" });
      await memory.facts.add({ ...PEER, content: "Never tell me about dog food", kind: "instruction" }, USER);
      await habit(dates);
      clock = new Date("2026-11-25T14:00:00.000Z");
      expect(await turn("What's the weather like?")).toBeNull();
    });

    it("keeps an aside back when a rule the user stated covers what it is about (§3.8, I19)", async () => {
      await setup();
      const e = await shirt();
      expect(await turn("doing laundry", "a")).toContain(e.id);
      h.close();

      await setup();
      await memory.facts.add({ ...PEER, content: "Never tell me about the laundry", kind: "instruction" }, USER);
      await shirt();
      expect(await turn("doing laundry")).toBeNull();
    });

    it("lets the lead save a cue intention with memory_write", async () => {
      await setup();
      await say("Remind me to ask John about the invoice next time he comes up");
      const write = memory
        .forAgent({ agentId: "lead-1", user: "ana", sessionId: "s1" })
        .tools.find((t) => t.name === "memory_write")!;
      const out = await write.execute({
        text: "Ask John about the invoice",
        kind: "commitment",
        cues: { people: ["John"] },
      });
      const id = /\[(e_\w+)\]/.exec(out)![1]!;
      expect(await memory.facts.get(id)).toMatchObject({
        trigger: "cue",
        cues: { people: ["john"] },
        basis: "explicit",
      });
      expect(await write.execute({ text: "y", cues: ["john"] })).toMatch(/^Not saved: cues is an object/);
      // Asked for by the user: one cue is enough, even at a low salience.
      await memory.facts.edit(id, { salience: 0.1 }, { author: "lead", agentId: "lead-1" });
      expect(await turn("Lunch with john")).toContain(id);
    });
  });
}

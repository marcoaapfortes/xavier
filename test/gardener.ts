/**
 * Conformance for §10 step 5: the gardener and the review queue for inferences. Dirty
 * queue, merges that carry signals, authority, digests and their erasure, expired facts,
 * habits, lessons and insights, declined premises and the recheck trigger, on every adapter.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemory,
  mockModel,
  type Actor,
  type Memory,
  type MemoryEvent,
  type MemoryOptions,
  type MockModel,
  type ModelRequest,
  type NewEntry,
} from "../src/index.js";
import type { Open, Opened } from "./conformance.js";

const USER: Actor = { author: "user" };
const LEAD: Actor = { author: "lead", agentId: "lead-1" };
const REVIEWER: Actor = { author: "reviewer", agentId: "reviewer" };
const T0 = new Date("2026-10-14T21:30:00.000Z");
const MIN = 60_000;
const DAY = 86_400_000;
const PEER = { path: "peers/ana.md", user: "ana" } as const;

type Script = ((req: ModelRequest) => unknown)[];

export function gardenerConformance(name: string, open: Open): void {
  let h: Opened;
  let memory: Memory;
  let clock: Date;
  let model: MockModel;
  let events: MemoryEvent[];

  const setup = async (script: Script = [], opts: Partial<MemoryOptions> = {}) => {
    h = open(":memory:");
    clock = T0;
    events = [];
    model = mockModel(script);
    memory = createMemory({
      db: h.db,
      now: () => clock,
      maintenance: "scheduled",
      signals: { "dog.breed": ["husky", "malinois"] },
      models: { gardener: model },
      ...opts,
    });
    memory.onEvent((e) => events.push(e));
    await memory.migrate();
    await memory.users.set("ana", { timezone: "America/Sao_Paulo" });
  };
  const add = (content: string, extra: Partial<NewEntry> = {}, actor: Actor = LEAD) =>
    memory.facts.add({ ...PEER, content, kind: "attribute", ...extra }, actor);
  const say = async (content: string, sessionId = "s1") => {
    const r = await memory.sessions.log(sessionId, { role: "user", content, user: "ana" });
    clock = new Date(clock.getTime() + MIN);
    return r.messageId;
  };
  const dirty = async () =>
    (await h.db.execute("SELECT content FROM entries WHERE dirty = 1 AND status = 'active' ORDER BY seq")).rows.map(
      (r) => String(r.content),
    );
  const row = async (id: string) => (await h.db.execute("SELECT * FROM entries WHERE id = ?", [id])).rows[0]!;
  const input = (call = 0) => model.calls[call]!.messages[0]!.content;
  const ops = (list: unknown[]) => () => ({ ops: list });

  describe(`${name}: gardener`, () => {
    afterEach(async () => {
      await memory.idle();
      h.close();
    });

    it("merges a duplicate, moves its signal and clears the queue (§3.3)", async () => {
      const ids: Record<string, string> = {};
      await setup([
        (req) => {
          ids.input = String(req.messages[0]!.content);
          return {
            ops: [
              { op: "edit_entry", id: ids.a, version: 1, text: "Has a Husky named Bo, adopted in 2025" },
              { op: "archive_entry", id: ids.b, version: 1, reason: `merged into ${ids.a}` },
            ],
          };
        },
      ]);
      const a = await add("Has a Husky named Bo");
      const b = await add("Adopted Bo, a Husky, in 2025");
      Object.assign(ids, { a: a.id, b: b.id });
      await memory.signals.set("ana", "dog.breed", "husky", { actor: REVIEWER, sourceEntryId: b.id });
      expect(await dirty()).toHaveLength(2);

      const [r] = await memory.tidy();
      expect(r).toMatchObject({ user: "ana", status: "ok", rows: 2 });
      expect(ids.input).toContain("<changed>");
      expect(ids.input).toContain("never recalled");
      expect(ids.input).toContain('dog.breed = "husky"');
      expect((await row(b.id)).status).toBe("archived");
      expect((await memory.facts.get(a.id))!.content).toBe("Has a Husky named Bo, adopted in 2025");
      // The value follows the fact it merged into (§2.2).
      const [signal] = await memory.signals.list("ana");
      expect(signal).toMatchObject({ key: "dog.breed", value: "husky", sourceEntryId: a.id });
      // The gardener's own writes do not queue the rows again.
      expect(await dirty()).toEqual([]);
      expect(await memory.tidy()).toEqual([]);
      expect(events.some((e) => e.type === "run" && e.role === "gardener" && e.status === "ok")).toBe(true);
    });

    it("never touches the user's rows; after a failed repair the subject rests a day (I5, I11)", async () => {
      let user = "";
      const bad = () => ({ ops: [{ op: "archive_entry", id: user, version: 1, reason: "stale" }] });
      await setup([bad, bad]);
      user = (await add("Lives in Lisbon", {}, USER)).id;
      await add("Works from home");

      const [r] = await memory.tidy();
      expect(r!.status).toBe("invalid");
      expect(r!.issues!.join(" ")).toContain("may not archive");
      expect(model.calls).toHaveLength(2);
      expect(String(model.calls[1]!.messages.at(-1)!.content)).toContain("Nothing was saved");
      expect((await row(user)).status).toBe("active");
      expect(await dirty()).toEqual([]);
      expect(events.some((e) => e.type === "rejected" && e.role === "gardener")).toBe(true);

      await add("Has a cat");
      expect(await memory.tidy()).toEqual([]);
      clock = new Date(clock.getTime() + DAY + MIN);
      model = mockModel([ops([])]);
      memory = createMemory({ db: h.db, now: () => clock, maintenance: "scheduled", models: { gardener: model } });
      expect((await memory.tidy())[0]).toMatchObject({ status: "ok", rows: 1 });
    });

    it("never merges away an open loop or an outcome: the plain fact goes into it instead (§3.3)", async () => {
      const ids: Record<string, string> = {};
      const merge = (from: string, into: string) => ({
        op: "archive_entry",
        id: ids[from],
        version: 1,
        reason: `merged into ${ids[into]}`,
      });
      await setup([
        () => ({ ops: [merge("task", "fact"), merge("outcome", "plain")] }),
        () => ({ ops: [merge("fact", "task"), merge("plain", "outcome")] }),
      ]);
      const desk = await add("Bought a standing desk", { kind: "episode" });
      ids.fact = (await add("Is waiting to send the tax forms")).id;
      ids.task = (await add("Has to send the tax forms", { kind: "commitment" })).id;
      ids.plain = (await add("The desk wobbles", { kind: "episode" })).id;
      ids.outcome = (
        await add("The desk turned out wobbly", { kind: "episode", outcomeOf: desk.id, valence: "bad" })
      ).id;
      expect((await memory.tidy())[0]).toMatchObject({ status: "ok" });
      const repair = model.calls[1]?.messages.at(-1)?.content;
      expect(repair).toContain(`${ids.task} is an open commitment; merge ${ids.fact} into it`);
      expect(repair).toContain(`${ids.outcome} holds an outcome; merge ${ids.plain} into it`);
      expect((await row(ids.task)).status).toBe("active");
      expect((await row(ids.outcome)).status).toBe("active");
    });

    it("rejects ids it was not shown and merges into rows archived in the same run (I12)", async () => {
      const ids: Record<string, string> = {};
      await setup([
        () => ({
          ops: [
            { op: "archive_entry", id: ids.a, version: 1, reason: `merged into ${ids.b}` },
            { op: "archive_entry", id: ids.b, version: 1, reason: `merged into ${ids.a}` },
            { op: "edit_entry", id: "e_missing", version: 1, text: "x" },
          ],
        }),
        () => ({ ops: [{ op: "archive_entry", id: ids.a, version: 1, reason: `contradicted by ${ids.b}` }] }),
      ]);
      ids.a = (await add("Prefers tea")).id;
      ids.b = (await add("Prefers coffee, not tea")).id;
      const [r] = await memory.tidy();
      expect(r!.issues).toBeUndefined();
      expect(r!.status).toBe("ok");
      const repair = model.calls[1]?.messages.at(-1)?.content;
      expect(repair).toContain("is archived in this run too");
      expect(repair).toContain("e_missing is not in your input");
      expect((await row(ids.a)).archived_reason).toBe(`contradicted by ${ids.b}`);
      expect((await row(ids.b)).status).toBe("active");
    });

    it("compacts old journal rows into a digest, and forgetting the fact erases the digest (§3.3, I13)", async () => {
      let summary = "";
      await setup([
        (req) => {
          summary = /\[(j_\w+)\]/.exec(String(req.messages[0]!.content))![1]!;
          return {
            ops: [{ op: "add_journal", type: "digest", text: "October: got a Husky, Bo.", replaces: [summary] }],
          };
        },
      ]);
      const m1 = await say("We got a Husky, his name is Bo");
      const fact = await add("Has a Husky named Bo", { originMsgIds: [m1] });
      const { rows } = await h.db.execute("SELECT seq FROM messages WHERE id = ?", [m1]);
      const seq = Number(rows[0]!.seq);
      await h.db.execute(
        "INSERT INTO journal (id, ns, subject, type, content, session_id, author, created_at, from_seq, to_seq) VALUES ('j_old', 'default', 'ana', 'session_summary', '- Got a Husky named Bo', 's1', 'reviewer', ?, ?, ?)",
        [clock.toISOString(), seq, seq],
      );
      await h.db.execute("UPDATE entries SET dirty = 0");
      clock = new Date(clock.getTime() + 31 * DAY);

      const [r] = await memory.tidy();
      expect(r).toMatchObject({ status: "ok", rows: 0, digests: 1 });
      expect(summary).toBe("j_old");
      const journal = (
        await h.db.execute("SELECT id, type, archived_at, replaced_by, author FROM journal ORDER BY seq")
      ).rows;
      expect(journal).toHaveLength(2);
      expect(journal[0]).toMatchObject({ id: "j_old", replaced_by: journal[1]!.id });
      expect(journal[0]!.archived_at).not.toBeNull();
      expect(journal[1]).toMatchObject({ type: "digest", author: "gardener", archived_at: null });

      // The digest is the month's life log: a period question finds it, labeled a summary (§4.2).
      const found = (await memory.recall("What was going on in October?", { user: "ana" })).find(
        (x) => x.kind === "digest",
      );
      expect(found).toMatchObject({
        source: "journal",
        path: "journal/2026-10.md",
        content: "October: got a Husky, Bo.",
      });
      const search = memory
        .forAgent({ agentId: "a", user: "ana", scope: "read" })
        .tools.find((t) => t.name === "memory_search")!;
      const out = await search.execute({ query: "what was going on in October?" });
      expect(out).toContain("October: got a Husky, Bo. (summary; journal/2026-10.md");

      const { receipt } = await memory.forget(fact.id);
      expect(receipt.rowCounts).toMatchObject({ journal_digests: 1, journal: 1 });
      expect((await h.db.execute("SELECT COUNT(*) AS n FROM journal")).rows[0]!.n).toBe(0);
    });

    it("insists every old journal row is covered by one digest", async () => {
      await setup([
        ops([]),
        ops([{ op: "add_journal", type: "digest", text: "Quiet month.", replaces: ["j_a", "j_b"] }]),
      ]);
      for (const id of ["j_a", "j_b"]) {
        await h.db.execute(
          "INSERT INTO journal (id, ns, subject, type, content, author, created_at) VALUES (?, 'default', 'ana', 'note', 'checked in', 'lead', ?)",
          [id, clock.toISOString()],
        );
      }
      clock = new Date(clock.getTime() + 31 * DAY);
      const [r] = await memory.tidy();
      expect(String(model.calls[1]!.messages.at(-1)!.content)).toContain("replace them with a digest");
      expect(r).toMatchObject({ status: "ok", digests: 1 });
    });

    it("archives expired temporary facts without a model call (§2.1)", async () => {
      await setup([]);
      const state = await add("Is in Rome until 2026-10-16", {
        kind: "state",
        expiresAt: new Date(T0.getTime() + 2 * DAY).toISOString(),
      });
      const mine = await add(
        "Is on holiday",
        { kind: "state", expiresAt: new Date(T0.getTime() + 2 * DAY).toISOString() },
        USER,
      );
      await h.db.execute("UPDATE entries SET dirty = 0");
      clock = new Date(T0.getTime() + 3 * DAY);
      const [r] = await memory.tidy();
      expect(r).toMatchObject({ status: "ok", written: 1 });
      expect(model.calls).toHaveLength(0);
      expect(String((await row(state.id)).archived_reason)).toMatch(/^expired 2026-10-1/);
      expect((await row(mine.id)).status).toBe("active");
    });

    it("adds a habit on three episodes, offers it as an aside, and a decline blocks the same premises (§3.8, §2.7)", async () => {
      const ids: string[] = [];
      const habit = () => ({
        op: "add_entry",
        kind: "attribute",
        text: "Buys dog food about every four weeks",
        premise_ids: ids,
        confidence: "medium",
        cues: { objects: ["dog food", "kibble"], activities: ["shopping"] },
      });
      await setup(
        [ops([{ ...habit(), premise_ids: ids.slice(0, 2) }]), ops([habit()]), ops([habit()]), ops([habit()])],
        { asides: true },
      );
      for (const d of ["2026-08-20", "2026-09-17", "2026-10-14"])
        ids.push((await add(`Bought dog food on ${d}`, { kind: "episode" })).id);

      const [r] = await memory.tidy();
      expect(r!.issues).toBeUndefined();
      expect(r!.status).toBe("ok");
      expect(String(model.calls[1]!.messages.at(-1)!.content)).toContain("a habit is built on at least 3 episodes");
      const [inferred] = await memory.inferences.list("ana");
      expect(inferred).toMatchObject({
        kind: "attribute",
        basis: "inferred",
        trigger: "cue",
        author: "gardener",
        premiseIds: ids,
      });

      const brief = await memory.prompt({ user: "ana", message: "I need to buy kibble today" });
      expect(brief).toContain("A habit they seem to have");
      expect(brief).toContain(inferred!.id);

      await memory.inferences.reject(inferred!.id);
      expect(await memory.inferences.list("ana")).toEqual([]);
      expect((await row(inferred!.id)).archived_reason).toBe("declined");
      // Same premises again: refused, twice, so nothing is written.
      await h.db.execute("UPDATE entries SET dirty = 1 WHERE id = ?", [ids[0]!]);
      const [again] = await memory.tidy();
      expect(again!.status).toBe("invalid");
      expect(again!.issues!.join(" ")).toContain("declined");
    });

    it("a habit carries its baseline: the newest premise and the median interval (§3.8)", async () => {
      const ids: string[] = [];
      const habit = () => ({
        op: "add_entry",
        kind: "attribute",
        text: "Buys dog food about every four weeks",
        premise_ids: ids,
        confidence: "medium",
        cues: { objects: ["dog food", "kibble"] },
      });
      await setup([ops([{ ...habit(), premise_ids: ids.slice(0, 2) }]), ops([habit()]), ops([habit()])]);
      for (const d of ["2026-08-20", "2026-09-17", "2026-10-14"]) {
        ids.push((await add(`Bought dog food on ${d}`, { kind: "episode", observedAt: `${d}T12:00:00.000Z` })).id);
      }
      const [r] = await memory.tidy();
      expect(r!.status).toBe("ok");
      // The newest premise dates it; the gaps are 28 and 27 days, so the median is 28.
      const [inferred] = await memory.inferences.list("ana");
      expect(inferred).toMatchObject({ lastSeenAt: "2026-10-14T12:00:00.000Z", periodDays: 28 });
      // Extending the premises moves the baseline; a habit with no baseline says so with nulls.
      const next = await add("Bought dog food on 2026-11-11", {
        kind: "episode",
        observedAt: "2026-11-11T12:00:00.000Z",
      });
      await memory.facts.edit(
        inferred!.id,
        { premiseIds: [...ids, next.id] },
        { author: "gardener", agentId: "gardener" },
      );
      const moved = (await h.db.execute("SELECT last_seen_at, period_days FROM entries WHERE id = ?", [inferred!.id]))
        .rows[0]!;
      expect(String(moved.last_seen_at)).toBe("2026-11-11T12:00:00.000Z");
      expect(Number(moved.period_days)).toBe(28);
      const plain = await add("Always parks in the shade", { kind: "attribute" });
      expect(plain).toMatchObject({ lastSeenAt: null, periodDays: null });
    });

    it("an insight joins two threads, at most one a week; approving makes it explicit (§3.9.6)", async () => {
      const ids: Record<string, string> = {};
      const insight = () => ({
        op: "add_entry",
        kind: "insight",
        text: "The Porto trip overlaps Joana's wedding on 2026-11-07",
        premise_ids: [ids.trip, ids.wedding],
        confidence: "high",
        cues: { places: ["porto"], people: ["joana"] },
      });
      const step = () => ({ ops: [insight()] });
      await setup([step, step, step]);
      const m1 = await say("Booked Porto for Nov 5 to 9", "s1");
      const m2 = await say("Joana's wedding is on Nov 7", "s2");
      ids.trip = (await add("Trip to Porto from 2026-11-05 to 2026-11-09", { kind: "goal", originMsgIds: [m1] })).id;
      ids.wedding = (await add("Joana's wedding is on 2026-11-07", { kind: "episode", originMsgIds: [m2] })).id;

      const [r] = await memory.tidy();
      expect(r!.issues).toBeUndefined();
      expect(r!.status).toBe("ok");
      expect(input()).toContain("New insight allowed: yes");
      const [found] = await memory.inferences.list("ana");
      expect(found).toMatchObject({ kind: "insight", trigger: "cue" });

      await h.db.execute("UPDATE entries SET dirty = 1 WHERE id = ?", [ids.trip]);
      const [again] = await memory.tidy();
      expect(again!.status).toBe("invalid");
      expect(input(1)).toContain("New insight allowed: no");

      const approved = await memory.inferences.confirm(found!.id);
      expect(approved).toMatchObject({ basis: "explicit", author: "user" });
      expect(await memory.inferences.list("ana")).toEqual([]);
    });

    it("refuses an insight whose premises share one conversation", async () => {
      const ids: string[] = [];
      const insight = ops([
        {
          op: "add_entry",
          kind: "insight",
          text: "Two plans clash",
          premise_ids: ids,
          confidence: "high",
          cues: { places: ["porto"] },
        },
      ]);
      await setup([insight, insight]);
      const m1 = await say("Going to Porto Nov 5");
      const m2 = await say("Dinner in Lisbon Nov 5");
      ids.push((await add("Goes to Porto on 2026-11-05", { kind: "goal", originMsgIds: [m1] })).id);
      ids.push((await add("Dinner in Lisbon on 2026-11-05", { kind: "goal", originMsgIds: [m2] })).id);
      const [r] = await memory.tidy();
      expect(r!.status).toBe("invalid");
      expect(r!.issues!.join(" ")).toContain("at least two different threads");
    });

    it("re-queues an inference when a premise stops being active (§2.7)", async () => {
      await setup([]);
      const p = await add("Ran on 2026-10-04", { kind: "episode" });
      const inferred = await add("Runs on Sundays", { basis: "inferred", premiseIds: [p.id] }, REVIEWER);
      await h.db.execute("UPDATE entries SET dirty = 0");
      await memory.facts.archive(p.id, "wrong date", USER);
      expect(Number((await row(inferred.id)).dirty)).toBe(1);
    });

    it("postpones when a limit is reached and leaves the queue as it was (§3.4)", async () => {
      await setup([ops([])], { limits: { tokens: 0 } });
      await add("Has a Husky named Bo");
      const [r] = await memory.tidy();
      expect(r!.status).toBe("postponed");
      expect(model.calls).toHaveLength(0);
      expect(await dirty()).toEqual(["Has a Husky named Bo"]);
    });
  });
}

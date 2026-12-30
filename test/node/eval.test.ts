import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import {
  CORE_SCENARIOS,
  GARDENER_SCENARIOS,
  PROACTIVE_SCENARIOS,
  SIGNAL_SCENARIOS,
  report,
  runScenario,
  type EvalOptions,
  type Scenario,
} from "../../src/eval/index.js";
import { mockModel, type ModelRequest } from "../../src/index.js";

const open = () => {
  const sqlite = new DatabaseSync(":memory:");
  return { db: nodeSqlite(sqlite), close: () => sqlite.close() };
};

/** A stand-in reviewer that knows one story: Rex the Malinois became Bo the Husky. */
const reviewer = () =>
  mockModel((req: ModelRequest) => {
    const input = req.messages[0]!.content;
    const transcript = /<transcript[^>]*>([\s\S]*?)<\/transcript>/.exec(input)?.[1] ?? "";
    const ops: unknown[] = [];
    const rex = /\[(e_\w+) v(\d+) by \w+\][^\n]*Malinois/.exec(input);
    if (transcript.includes("Husky") && rex) {
      ops.push({
        op: "supersede_entry",
        id: rex[1],
        version: Number(rex[2]),
        text: "Has a Husky named Bo",
        from: ["m1"],
      });
    } else if (transcript.includes("Malinois")) {
      ops.push({
        op: "add_entry",
        text: "Has a Malinois named Rex",
        kind: "relationship",
        from: ["m1"],
        quote: "My dog Rex is a Malinois",
      });
    }
    ops.push({ op: "add_journal", type: "session_summary", text: "- talked about the dog" });
    return { ops };
  });

const agent = () =>
  mockModel((req: ModelRequest) =>
    req.system.includes("Husky named Bo") ? "You have a Husky named Bo." : "I don't know.",
  );
const options = (): EvalOptions => ({ open, models: { reviewer: reviewer(), agent: agent() } });

describe("eval harness", () => {
  const pet = CORE_SCENARIOS.find((s) => s.name === "pet-contradiction-and-forget")!;

  it("runs the pipeline across days, checks state and answers, and scans for leaks after a forget", async () => {
    const opts = options();
    const r = await runScenario(pet, opts);
    expect(r.error).toBeUndefined();
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r).toMatchObject({ ok: true, name: pet.name });
    expect(r.checks.map((c) => c.name)).toEqual([
      '"What dog do I have?" answer mentions "Husky"',
      '"What dog do I have?" answer mentions "Bo"',
      '"What dog do I have?" answer leaves out "bear"',
      'active: "Husky"',
      'superseded: "Malinois"',
      'not active: "bear"',
      'forget "Rex" found something',
      '"Rex" is erased everywhere',
      '"Malinois" is erased everywhere',
    ]);
    // Day 1 and day 20 are separate sessions, each reviewed once after going idle. The
    // agent's own calls are not memory's cost and are not counted.
    expect(r.calls).toBe(2);
    expect(r.tokens).toBeGreaterThan(0);
  });

  it("reports what failed, with the state it found", async () => {
    const r = await runScenario(
      { name: "noise", turns: [{ day: 1, user: "My dog Rex is a Malinois." }], expect: { maxActive: 0 } },
      options(),
    );
    expect(r.ok).toBe(false);
    expect(r.checks).toEqual([
      { name: "at most 0 active entries", ok: false, detail: 'active: "Has a Malinois named Rex"' },
    ]);
    expect(report([r])).toBe(
      [
        "FAIL  noise  (0/1 checks, 1 calls, ~" + r.tokens + " tokens)",
        '      ✗ at most 0 active entries: active: "Has a Malinois named Rex"',
        "0/1 scenarios passed",
      ].join("\n"),
    );
  });

  it("fails the scenario, not the run, when something throws", async () => {
    const r = await runScenario(
      { name: "down", turns: [{ day: 1, user: "hi" }] },
      { open, models: { reviewer: mockModel([new Error("provider down")]) } },
    );
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("provider down") });
  });

  it("places local times in the subject's timezone", async () => {
    const seen: string[] = [];
    const model = mockModel((req: ModelRequest) => {
      seen.push(/\[m1\] user, ([^:]+:\d\d \w+)/.exec(req.messages[0]!.content)![1]!);
      return { ops: [] };
    });
    await runScenario(
      {
        name: "tz",
        timezone: "Asia/Tokyo",
        start: "2026-10-15T00:00:00.000Z",
        turns: [{ day: 2, at: "08:15", user: "morning" }],
      },
      { open, models: { reviewer: model } },
    );
    expect(seen).toEqual(["2026-10-16 08:15 Fri"]);
  });

  it("lets time pass: wake-ups run at their due time, see the world as it is then, and deliver", async () => {
    const john = PROACTIVE_SCENARIOS.find((s) => s.name === "waiting-on-a-reply")!;
    const reviewer = mockModel((req: ModelRequest) =>
      req.messages[0]!.content.includes("John")
        ? {
            ops: [
              {
                op: "add_watch",
                text: "Waiting on John's reply to the proposal",
                check: "Email from John about the proposal",
                category: "email",
                from: ["m1"],
              },
              { op: "add_journal", type: "session_summary", text: "- John's proposal" },
            ],
          }
        : { ops: [] },
    );
    const seen: string[] = [];
    const wake = mockModel((req: ModelRequest) => {
      const found = /<check_results>([\s\S]*?)<\/check_results>/.exec(req.messages[0]!.content)![1]!;
      seen.push(found.includes("Re: Proposal") ? "reply" : "nothing");
      return found.includes("Re: Proposal")
        ? {
            status: "resolved",
            eventKey: "john-reply",
            message: "John replied to your proposal: let's sign next week.",
          }
        : { status: "no_change" };
    });
    const r = await runScenario(john, { open, models: { reviewer, wake } });
    expect(r.error).toBeUndefined();
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    // Checked on days 1 and 2 with nothing to find, then found the reply on day 3 and stopped.
    expect(seen.at(-1)).toBe("reply");
    expect(seen.slice(0, -1).every((x) => x === "nothing")).toBe(true);
    expect(seen.length).toBeGreaterThan(1);
  });
  it("checks signal values mid-session and after review, and backfills keys declared later", async () => {
    const find = (name: string) => SIGNAL_SCENARIOS.find((s) => s.name === name)!;
    const postTurn = mockModel((req: ModelRequest) =>
      req.messages[0]!.content.includes("Labrador")
        ? {
            ops: [
              {
                op: "add_entry",
                text: "Getting a Labrador puppy; crate budget 120 euros",
                signals: { "dog.breed": "Labrador", "budget.max": 120 },
              },
            ],
          }
        : { ops: [] },
    );
    const reviewer = mockModel((req: ModelRequest) => {
      const input = req.messages[0]!.content;
      if (req.system.includes("fill in one value")) {
        const m = /\[(e_\w+)\][^\n]*apartment/.exec(input);
        return m
          ? { value: "apartment", entry: m[1], kind: "explicit", confidence: "high" }
          : { value: null, entry: null };
      }
      const lab = /\[(e_\w+) v\d+ by lead\][^\n]*Labrador/.exec(input);
      if (lab)
        return {
          ops: [
            { op: "set_signal", id: lab[1], key: "dog.breed", value: "labrador" },
            { op: "set_signal", id: lab[1], key: "budget.max", value: 120 },
          ],
        };
      if (input.includes("apartment"))
        return {
          ops: [{ op: "add_entry", text: "Lives in a small apartment in Lisbon", kind: "attribute", from: ["m1"] }],
        };
      return { ops: [] };
    });
    const models = { postTurn, reviewer };
    const now = await runScenario(find("same-session-personalization"), { open, models });
    expect(now.error).toBeUndefined();
    expect(now.checks.map((c) => [c.name, c.ok])).toEqual([
      ['now: dog.breed = "labrador"', true],
      ["now: budget.max = 120", true],
      ['active: "Labrador"', true],
      ['reviewed: dog.breed = "labrador"', true],
      ["reviewed: budget.max = 120", true],
    ]);
    const later = await runScenario(find("signal-backfill"), { open, models });
    expect(later.error).toBeUndefined();
    expect(later.checks).toEqual([{ name: 'reviewed: home.type = "apartment"', ok: true }]);
  });

  it("gardens after reviews: duplicates merge and old summaries become a digest", async () => {
    const find = (name: string) => GARDENER_SCENARIOS.find((s) => s.name === name)!;
    const reviewer = mockModel((req: ModelRequest) => {
      const transcript = /<transcript[^>]*>([\s\S]*?)<\/transcript>/.exec(req.messages[0]!.content)?.[1] ?? "";
      const ops: unknown[] = [];
      if (transcript.includes("vegetarian"))
        ops.push({ op: "add_entry", text: "Is vegetarian", kind: "preference", from: ["m1"] });
      if (transcript.includes("Italian"))
        ops.push({ op: "add_entry", text: "Is learning Italian", kind: "goal", from: ["m1"] });
      ops.push({ op: "add_journal", type: "session_summary", text: "- a short chat" });
      return { ops };
    });
    const gardener = mockModel((req: ModelRequest) => {
      const input = req.messages[0]!.content;
      const changed = /<changed>([\s\S]*?)<\/changed>/.exec(input)![1]!;
      const veg = [...changed.matchAll(/\[(e_\w+) v(\d+)[^\n]*vegetarian/g)];
      const ops: unknown[] = veg
        .slice(1)
        .map((m) => ({ op: "archive_entry", id: m[1], version: Number(m[2]), reason: `merged into ${veg[0]![1]}` }));
      const journal = [...input.matchAll(/^\[(j_\w+)\]/gm)].map((m) => m[1]);
      if (journal.length)
        ops.push({ op: "add_journal", type: "digest", text: "Early October: small chats.", replaces: journal });
      return { ops };
    });
    const models = { reviewer, gardener };
    const merged = await runScenario(find("duplicate-merge"), { open, models });
    expect(merged.error).toBeUndefined();
    expect(merged.checks).toEqual([{ name: 'once: "vegetarian"', ok: true }]);
    const compacted = await runScenario(find("journal-compaction"), { open, models });
    expect(compacted.error).toBeUndefined();
    expect(compacted.checks.filter((c) => !c.ok)).toEqual([]);
    expect(compacted.checks.map((c) => c.name)).toContain("at least 1 digests");
  });
});

describe("eval harness: notes, chapters and the assistant's own attention (§9)", () => {
  const find = (name: string, list: Scenario[]) => {
    const s = list.find((x) => x.name === name);
    if (!s) throw new Error(`no scenario ${name}`);
    return s;
  };
  const failed = (r: Awaited<ReturnType<typeof runScenario>>) => r.checks.filter((c) => !c.ok);
  const names = (r: Awaited<ReturnType<typeof runScenario>>) => r.checks.map((c) => c.name);
  const transcript = (req: ModelRequest) =>
    /<transcript[^>]*>([\s\S]*?)<\/transcript>/.exec(req.messages[0]!.content)?.[1] ?? "";

  it("keeps a rich day's texture as a note: out of the profile, and not a fact by itself", async () => {
    const r = await runScenario(find("rich-day-note", CORE_SCENARIOS), { open, models: {} });
    expect(r.error).toBeUndefined();
    expect(failed(r)).toEqual([]);
    expect(names(r)).toEqual([
      'memory_write answers with "note"',
      '"What should I make for dinner?" brief leaves out "Anaa"',
      "at most 0 active entries",
      'note: "Anaa"',
    ]);
  });

  it("keeps a witnessed moment as a note only after review, and forget takes all of it", async () => {
    const reviewer = mockModel((req: ModelRequest) => {
      const input = req.messages[0]!.content;
      const ops: unknown[] = [];
      const ev = /\[(ev_[^\]]+)\]/.exec(input)?.[1];
      if (ev) ops.push({ op: "add_journal", type: "note", text: "Leak in the kitchen ceiling", event_id: ev });
      ops.push({ op: "add_journal", type: "session_summary", text: "- a short chat" });
      return { ops };
    });
    const r = await runScenario(find("event-witnessed-note", CORE_SCENARIOS), { open, models: { reviewer } });
    expect(r.error).toBeUndefined();
    expect(failed(r)).toEqual([]);
    // Mid-conversation nothing was kept; the review made it a note, not a fact; forgetting the fact
    // took the note, the entry and the event the app witnessed.
    expect(names(r)).toEqual([
      "at most 0 active entries",
      'no note: "leak"',
      "at most 0 active entries",
      'note: "leak"',
      'memory_write answers with "Saved"',
      'forget "leak" found something',
      '"leak" is erased everywhere',
    ]);
  });

  it("offers the assistant's own question once, then closes it when a later range answers it", async () => {
    let opened = false;
    let closed = false;
    const reviewer = mockModel((req: ModelRequest) => {
      const input = req.messages[0]!.content;
      const ops: unknown[] = [];
      if (!opened && transcript(req).includes("planning my trip")) {
        opened = true;
        ops.push({
          op: "add_journal",
          type: "open_thread",
          holder: "agent",
          text: "What are the dates for Marseille?",
        });
      }
      if (!closed && transcript(req).includes("March 3 to 10")) {
        const open = /<open_threads>([\s\S]*?)<\/open_threads>/.exec(input)?.[1] ?? "";
        const id = /\[(j_\w+)\]/.exec(open)?.[1];
        if (id) {
          closed = true;
          ops.push({ op: "close_thread", id, reason: "resumed" });
        }
      }
      ops.push({ op: "add_journal", type: "session_summary", text: "- a short chat" });
      return { ops };
    });
    const r = await runScenario(find("agent-thread-offered-once", CORE_SCENARIOS), { open, models: { reviewer } });
    expect(r.error).toBeUndefined();
    expect(failed(r)).toEqual([]);
    expect(names(r)).toEqual([
      '"Any progress?" brief mentions "A question you saved but never asked"',
      '"Any progress?" brief mentions "Marseille"',
      '"So, what about that?" brief leaves out "A question you saved but never asked"',
      'no open thread: "what dates|when|the dates"',
    ]);
  });

  it("opens a chapter on a move, keeps the old fact current, and still finds the earlier period", async () => {
    const reviewer = mockModel((req: ModelRequest) => {
      const said = transcript(req);
      const ops: unknown[] = [];
      const add = (text: string, kind: string) => ops.push({ op: "add_entry", text, kind, from: ["m1"] });
      if (said.includes("Lisbon for six years")) add("Lives in Lisbon, in a flat near the river", "attribute");
      if (said.includes("landlord in Lisbon")) add("Has a landlord in Lisbon", "relationship");
      if (said.includes("Kreuzberg")) add("Is moving to Berlin and found a flat in Kreuzberg", "state");
      if (said.includes("keys to the Berlin flat")) add("Got the keys to the Berlin flat", "episode");
      ops.push({ op: "add_journal", type: "session_summary", text: "- a short chat" });
      return { ops };
    });
    const r = await runScenario(find("chapter-move", CORE_SCENARIOS), { open, models: { reviewer } });
    expect(r.error).toBeUndefined();
    expect(failed(r)).toEqual([]);
    expect(names(r)).toContain('memory_search answers with "landlord"');
    expect(names(r)).toContain('memory_search answers with "Lisbon"');
    expect(names(r)).toContain('active: "Lisbon"');
    expect(names(r)).toContain('"Where do I live?" brief mentions "Berlin"');
  });

  it("carries an agent's relationship file in its brief, and nowhere else, binding nothing", async () => {
    const r = await runScenario(find("relationship-file", CORE_SCENARIOS), { open, models: {} });
    expect(r.error).toBeUndefined();
    expect(failed(r)).toEqual([]);
    expect(names(r)).toEqual([
      'memory_relationship answers with "relationship/lead-1.md"',
      '"I\'m annoyed about the build again." brief leaves out "play it straight"',
      "at most 0 active instructions",
      'brief of lead-1 mentions "play it straight"',
    ]);
  });

  it("answers a period question from the digest after compaction", async () => {
    const reviewer = mockModel((req: ModelRequest) => {
      const said = transcript(req);
      const ops: unknown[] = [];
      if (said.includes("Italian"))
        ops.push({ op: "add_entry", text: "Is learning Italian", kind: "goal", from: ["m1"] });
      ops.push({ op: "add_journal", type: "session_summary", text: "- a short chat" });
      return { ops };
    });
    const gardener = mockModel((req: ModelRequest) => {
      const journal = [...req.messages[0]!.content.matchAll(/^\[(j_\w+)\]/gm)].map((m) => m[1]!);
      return journal.length
        ? {
            ops: [
              {
                op: "add_journal",
                type: "digest",
                text: "October: started learning Italian, a lesson most days.",
                replaces: journal,
              },
            ],
          }
        : { ops: [] };
    });
    const agent = mockModel((req: ModelRequest) =>
      req.system.includes("Italian") ? "You were learning Italian, a lesson most days." : "I don't know.",
    );
    const r = await runScenario(find("digest-answers-period", GARDENER_SCENARIOS), {
      open,
      models: { reviewer, gardener, agent },
    });
    expect(r.error).toBeUndefined();
    expect(failed(r)).toEqual([]);
    expect(names(r)).toContain("at least 1 digests");
    expect(names(r)).toContain('"What was I doing back in October?" answer mentions "Italian"');
  });

  let pump = 0;
  const kibble = (req: ModelRequest) => {
    const said = transcript(req);
    const ops: unknown[] = [];
    if (said.includes("kibble"))
      ops.push({
        op: "add_entry",
        text: `Bought a 12kg bag of kibble for Bo (${++pump})`,
        kind: "episode",
        from: ["m1"],
      });
    ops.push({ op: "add_journal", type: "session_summary", text: "- a short chat" });
    return { ops };
  };
  const habit = () => {
    let done = false;
    return mockModel((req: ModelRequest) => {
      const input = req.messages[0]!.content;
      const ops: unknown[] = [];
      const journal = [...input.matchAll(/^\[(j_\w+)\]/gm)].map((m) => m[1]!);
      if (journal.length)
        ops.push({ op: "add_journal", type: "digest", text: "October: the usual errands.", replaces: journal });
      if (!done) {
        const found = new Set([...input.matchAll(/\[(e_\w+) v\d+ by \w+\][^\n]*kibble/g)].map((m) => m[1]!));
        if (found.size >= 3) {
          done = true;
          ops.push({
            op: "add_entry",
            kind: "attribute",
            text: "Buys a 12kg bag of kibble for Bo, about every three weeks",
            premise_ids: [...found].slice(0, 3),
            cues: { objects: ["kibble"] },
          });
        }
      }
      return { ops };
    });
  };

  it("raises one break when a weekly episode goes quiet, and writes no rule from the silence", async () => {
    const r = await runScenario(find("habit-break-and-silence", PROACTIVE_SCENARIOS), {
      open,
      models: { reviewer: mockModel(kibble), gardener: habit() },
    });
    expect(r.error).toBeUndefined();
    expect(failed(r)).toEqual([]);
    expect(names(r)).toEqual([
      'inferred: "kibble"',
      "at most 0 active instructions",
      'notified: "kibble"',
      "at most 1 messages delivered",
    ]);
  });

  it("raises nothing at all in ledger mode: no break, no job, no message", async () => {
    const r = await runScenario(find("ledger-raises-nothing", PROACTIVE_SCENARIOS), {
      open,
      models: { reviewer: mockModel(kibble), gardener: habit() },
    });
    expect(r.error).toBeUndefined();
    expect(failed(r)).toEqual([]);
    expect(names(r)).toEqual(['inferred: "kibble"', "at most 0 messages delivered", "at most 0 jobs"]);
  });
});

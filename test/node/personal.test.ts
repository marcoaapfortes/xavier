/**
 * The personal CLI path (§5.3): ticking commands opt into personal attention, a due check
 * is a brief for the agent over MCP, and a brief with no client waits for the next session.
 * `createMemory()` without that opt-in stays explicit-only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { attachHost, createMemory, type HostBrief, type Memory, type MemoryOptions } from "../../src/index.js";
import { createMcpServer } from "../../src/integrations/mcp.js";
import {
  NUDGE_METHOD,
  agentBrief,
  attachPersonalAgent,
  memoryOptionsForCommand,
  resumePersonalSession,
  type Nudge,
} from "../../src/integrations/personal.js";
import type { Scope } from "../../src/agent/tools.js";
import type { DueTask } from "../../src/proactive/wakeups.js";

const HOUR = 3_600_000;
const T0 = new Date("2026-10-14T15:00:00.000Z");
const USER = { author: "user" as const };

describe("personal CLI wake path", () => {
  const open: DatabaseSync[] = [];

  afterEach(() => {
    for (const db of open) db.close();
    open.length = 0;
  });

  const memoryWith = (opts: Partial<MemoryOptions> = {}) => {
    const sqlite = new DatabaseSync(":memory:");
    open.push(sqlite);
    let clock = T0;
    const memory = createMemory({
      ...opts,
      db: nodeSqlite(sqlite),
      now: () => clock,
      maintenance: "scheduled",
    });
    return {
      memory,
      advance(ms: number) {
        clock = new Date(clock.getTime() + ms);
      },
    };
  };

  it("opts the ticking commands into personal attention unless proactive is already set", () => {
    expect(memoryOptionsForCommand("mcp", undefined)).toEqual({ attention: "personal" });
    expect(memoryOptionsForCommand("mirror", "")).toEqual({ attention: "personal" });
    expect(memoryOptionsForCommand("serve", "  ")).toEqual({ attention: "personal" });
    expect(memoryOptionsForCommand("mcp", "off")).toEqual({ attention: "personal", proactive: "off" });
    expect(memoryOptionsForCommand("mcp", "explicit-only")).toEqual({
      attention: "personal",
      proactive: "explicit-only",
    });
    for (const command of ["tick", "status", "export", "forget", "tasks", "migrate"]) {
      expect(memoryOptionsForCommand(command, "implicit")).toEqual({});
    }
    expect(() => memoryOptionsForCommand("mcp", "always")).toThrow(/--proactive is one of/);
  });

  it("leaves createMemory() explicit-only, and lets personal attention surface a due habit", async () => {
    const dates = ["2026-08-20", "2026-09-17", "2026-10-14"];
    const habit = async (memory: Memory) => {
      const ids: string[] = [];
      for (const d of dates) {
        const e = await memory.facts.add(
          {
            path: "peers/ana.md",
            user: "ana",
            content: `Bought dog food on ${d}`,
            kind: "episode",
            observedAt: `${d}T12:00:00.000Z`,
          },
          USER,
        );
        ids.push(e.id);
      }
      return memory.facts.add(
        {
          path: "peers/ana.md",
          user: "ana",
          content: "Buys dog food about every four weeks",
          kind: "attribute",
          basis: "inferred",
          trigger: "cue",
          premiseIds: ids,
          cues: { objects: ["dog food"] },
        },
        USER,
      );
    };
    const aside = async (memory: Memory) => {
      await memory.sessions.log("s1", { role: "user", content: "What's the weather like?", user: "ana" });
      const text = (await memory.promptParts({ user: "ana", message: "What's the weather like?" })).memory;
      return /<aside>[\s\S]*?<\/aside>/.exec(text)?.[0] ?? null;
    };

    const ledger = memoryWith();
    await ledger.memory.migrate();
    ledger.memory.onTaskDue(async () => ({ status: "fired", message: "spoken" }));
    ledger.memory.onNotification(() => undefined);
    await ledger.memory.tasks.create("ana", { text: "Waiting on the landlord", origin: "implicit" });
    ledger.advance(HOUR);
    expect(await ledger.memory.tasks.run()).toMatchObject({ checked: 0, fired: 0 });
    await habit(ledger.memory);
    ledger.advance(42 * 24 * HOUR);
    expect(await aside(ledger.memory)).toBeNull();

    const personal = memoryWith(memoryOptionsForCommand("mcp", undefined));
    await personal.memory.migrate();
    const agent = attachPersonalAgent(personal.memory, { user: "ana" });
    await personal.memory.tasks.create("ana", { text: "Waiting on the landlord's reply", origin: "implicit" });
    personal.advance(HOUR);
    expect(await personal.memory.tasks.run()).toMatchObject({ checked: 1, fired: 1, delivered: 0 });
    expect((await personal.memory.notifications.list("ana"))[0]).toMatchObject({ status: "pending" });
    const kept = await habit(personal.memory);
    personal.advance(42 * 24 * HOUR);
    expect(await aside(personal.memory)).toContain(kept.id);
    agent.stop();

    const held = memoryWith(memoryOptionsForCommand("serve", "explicit-only"));
    await held.memory.migrate();
    attachPersonalAgent(held.memory, { user: "ana" }).stop();
    held.memory.onTaskDue(async () => ({ status: "fired", message: "spoken" }));
    await held.memory.tasks.create("ana", { text: "Waiting on the landlord", origin: "implicit" });
    held.advance(HOUR);
    expect(await held.memory.tasks.run()).toMatchObject({ checked: 0, fired: 0 });
  });

  it("delivers a brief to a connected MCP client and does not speak it", async () => {
    const { memory, advance, personal, nudges, server } = await session();
    await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await resumePersonalSession(server, personal);
    expect(personal.connected).toBe(true);

    await memory.tasks.create("ana", {
      text: "Waiting for John's reply",
      body: "Email from John about the proposal",
      deliverTo: "s1",
    });
    advance(HOUR);
    expect(await memory.tasks.run()).toMatchObject({ checked: 1, fired: 1, delivered: 1 });

    expect(nudges).toHaveLength(1);
    const nudge = nudges[0]!;
    expect(nudge.method).toBe(NUDGE_METHOD);
    expect(nudge.params.brief).toContain("Brief for you, the agent. This is not a message for the user.");
    expect(nudge.params.brief).toContain("Waiting for John's reply");
    expect(nudge.params.brief).not.toContain("Return JSON");
    expect(nudge.params.summary).toBe("Waiting for John's reply");
    expect(await memory.notifications.list("ana")).toMatchObject([
      { status: "delivered", messageId: null, message: nudge.params.brief },
    ]);
    expect(await memory.sessions.messages("s1")).toEqual([]);
  });

  it("keeps the brief pending while disconnected and delivers it on the next session", async () => {
    const { memory, advance, personal, nudges, server } = await session();
    await memory.tasks.create("ana", { text: "Waiting for John's reply", deliverTo: "s1" });
    advance(HOUR);
    expect(await memory.tasks.run()).toMatchObject({ fired: 1, delivered: 0 });
    expect(nudges).toEqual([]);
    expect(await memory.notifications.list("ana")).toMatchObject([{ status: "pending" }]);
    expect(await memory.sessions.messages("s1")).toEqual([]);

    await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await resumePersonalSession(server, personal);

    expect(nudges).toHaveLength(1);
    expect(nudges[0]!.params.brief).toContain("Waiting for John's reply");
    expect(nudges[0]!.params.brief).toContain("not a message for the user");
    expect(await memory.notifications.list("ana")).toMatchObject([{ status: "delivered", messageId: null }]);
    expect(await memory.sessions.messages("s1")).toEqual([]);
  });

  it("runs and delivers only the bound user's checks, leaving everyone else's to their own app", async () => {
    const s = await session();
    const { memory, personal, nudges } = s;
    await personal.connect();
    await memory.tasks.create("bob", { text: "Bob's clinic results" });
    await memory.tasks.create("ana", { text: "Waiting for John's reply" });
    s.advance(HOUR);
    expect(await memory.tasks.run()).toMatchObject({ fired: 1, delivered: 1 });
    expect(nudges.map((n) => n.params.user)).toEqual(["ana"]);
    expect((await memory.next())?.getTime()).toBeGreaterThan(T0.getTime() + HOUR);

    personal.stop();
    const said: string[] = [];
    memory.onTaskDue((req) => Promise.resolve({ status: "fired", message: `Reminder: ${req.job.text}` }));
    memory.onNotification((n) => void said.push(n.message));
    await memory.tasks.run();
    expect(said).toEqual(["Reminder: Bob's clinic results"]);
  });

  it("follows a merge: the old id's agent gets the briefs of the user it became", async () => {
    const s = await session();
    const { memory, personal, nudges } = s;
    await memory.users.merge("ana", "ana@example.com");
    await personal.connect();
    await memory.tasks.create("ana@example.com", { text: "Waiting for John's reply" });
    s.advance(HOUR);
    await memory.tasks.run();
    expect(nudges).toHaveLength(1);
  });

  it("streams a pending brief when the HTTP session opens", async () => {
    const { memory, advance, personal } = await session();
    const server = createMcpServer(memory, { user: "ana", scope: "write", personal });
    await memory.tasks.create("ana", { text: "Rex's vet invoice", deliverTo: "s1" });
    advance(HOUR);
    await memory.tasks.run();
    expect(await memory.sessions.messages("s1")).toEqual([]);

    const res = await server.fetch(new Request("http://127.0.0.1/mcp", { method: "GET" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    const text = new TextDecoder().decode(value);
    expect(text).toContain(`event: message\ndata: `);
    const nudge = JSON.parse(text.slice(text.indexOf("data: ") + 6)) as Nudge;
    expect(nudge.method).toBe(NUDGE_METHOD);
    expect(nudge.params.brief).toContain("Rex's vet invoice");
    expect(nudge.params.brief).toContain("not a message for the user");
    expect(await memory.notifications.list("ana")).toMatchObject([{ status: "delivered", messageId: null }]);
    expect(await memory.sessions.messages("s1")).toEqual([]);
  });

  it("keeps a mirror tick pending in the database until a later session delivers it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xavier-mirror-"));
    const file = join(dir, "memory.db");
    let clock = T0;
    const openOnFile = () => {
      const sqlite = new DatabaseSync(file);
      open.push(sqlite);
      return {
        sqlite,
        memory: createMemory({
          ...memoryOptionsForCommand("mirror", undefined),
          db: nodeSqlite(sqlite),
          now: () => clock,
          maintenance: "scheduled",
        }),
      };
    };
    try {
      const first = openOnFile();
      await first.memory.migrate();
      await first.memory.users.set("ana", { timezone: "UTC" });
      const mirror = attachPersonalAgent(first.memory, { user: "ana" });
      await first.memory.tasks.create("ana", {
        text: "Waiting for John's reply",
        body: "The cobalt detail stays in the row",
      });
      clock = new Date(clock.getTime() + HOUR);
      expect(await first.memory.tasks.run()).toMatchObject({ fired: 1, delivered: 0 });
      const pending = (await first.memory.notifications.list("ana"))[0]!;
      expect(pending).toMatchObject({ status: "pending" });
      expect(pending.message).toContain("Waiting for John's reply");
      expect(pending.message).toContain("cobalt detail");
      expect(await first.memory.sessions.messages("s1")).toEqual([]);

      await mirror.connect();
      expect(mirror.connected).toBe(false);
      expect(await first.memory.notifications.list("ana")).toMatchObject([{ id: pending.id, status: "pending" }]);

      mirror.stop();
      await first.memory.idle();
      open.splice(open.indexOf(first.sqlite), 1);
      first.sqlite.close();

      const second = openOnFile();
      const nudges: Nudge[] = [];
      const personal = attachPersonalAgent(second.memory, { user: "ana", scope: "write" });
      personal.subscribe((nudge) => nudges.push(nudge));
      const server = createMcpServer(second.memory, { user: "ana", scope: "write" });
      await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      await resumePersonalSession(server, personal);

      expect(nudges).toHaveLength(1);
      expect(nudges[0]!.params.notificationId).toBe(pending.id);
      expect(nudges[0]!.params.brief).toContain("Waiting for John's reply");
      expect(nudges[0]!.params.brief).toContain("cobalt detail");
      expect(await second.memory.notifications.list("ana")).toMatchObject([
        { id: pending.id, status: "delivered", messageId: null },
      ]);
      expect(await second.memory.sessions.messages("s1")).toEqual([]);
      personal.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("withholds the brief from a read scope and keeps it for write and propose", async () => {
    const rule = "Never speak rule-token-quartz";
    const fact = "Ana keeps a spare brass key in the cedar drawer (fact-token-obsidian)";
    const job = "Waiting on the spare brass key";
    const body = "The cedar drawer was mentioned. job-token-marrow";
    const secrets = [
      "rule-token-quartz",
      "fact-token-obsidian",
      "job-token-marrow",
      "spare brass key",
      "<memory_brief>",
      "<job>",
    ];

    for (const scope of ["read", "write", "propose"] as const) {
      const nudge = await scopedBrief(scope, rule, fact, job, body);
      const wire = JSON.stringify(nudge);
      if (scope === "read") {
        expect(nudge.params.summary).toBeNull();
        expect(nudge.params.brief).toBe(
          "Brief for you, the agent. This is not a message for the user.\nA background check is due. Use your tools. Tell the user only if it matters, in your own words.",
        );
        for (const secret of secrets) expect(wire).not.toContain(secret);
      } else {
        expect(nudge.params.summary).toBe(job);
        for (const secret of secrets) expect(nudge.params.brief).toContain(secret);
      }
    }
  });

  it("hands a personal host the brief and does not speak it", async () => {
    const { memory, advance } = memoryWith({ attention: "personal" });
    await memory.migrate();
    await memory.users.set("ana", { timezone: "UTC" });
    await memory.facts.add(
      { path: "peers/ana.md", user: "ana", content: "Never speak rule-token-quartz", kind: "instruction" },
      USER,
    );
    const briefs: HostBrief[] = [];
    const host = await attachHost(memory, (brief) => {
      briefs.push(brief);
    });
    await memory.sessions.log("s1", { role: "user", content: "What's the weather like?", user: "ana" });
    await memory.tasks.create("ana", { text: "Waiting for John's reply", body: "job-token-marrow", deliverTo: "s1" });
    advance(HOUR);
    expect(await memory.tick()).toMatchObject({ tasks: { fired: 1, delivered: 1 } });

    expect(briefs).toHaveLength(1);
    const brief = briefs[0]!;
    expect(brief.brief).toContain("Brief for you, the agent. This is not a message for the user.");
    expect(brief.brief).toContain("Waiting for John's reply");
    expect(brief.brief).toContain("rule-token-quartz");
    expect(brief.brief).toContain("job-token-marrow");
    expect(brief.brief).not.toContain("Return JSON");
    expect(brief.summary).toBe("Waiting for John's reply");
    expect(brief.deliverTo).toBe("s1");
    expect(await memory.notifications.list("ana")).toMatchObject([
      { id: brief.notificationId, status: "delivered", messageId: null },
    ]);
    expect(await memory.sessions.messages("s1")).toMatchObject([{ role: "user", content: "What's the weather like?" }]);

    host.stop();
    await memory.tasks.create("ana", { text: "Waiting on the other reply" });
    advance(HOUR);
    const after = await memory.tasks.run();
    expect(after.fired).toBe(0);
    expect(after.delivered).toBe(0);
    expect(after.postponed).toBeGreaterThan(0);
    expect(briefs).toHaveLength(1);
  });

  it("leaves the brief pending when the host cannot take it", async () => {
    const { memory, advance } = memoryWith({ attention: "personal" });
    await memory.migrate();
    await memory.users.set("ana", { timezone: "UTC" });
    const host = await attachHost(memory, () => {
      throw new Error("telegram down");
    });
    await memory.tasks.create("ana", { text: "Waiting for John's reply", deliverTo: "s1" });
    advance(HOUR);
    expect(await memory.tasks.run()).toMatchObject({ fired: 1, delivered: 0 });
    expect(await memory.notifications.list("ana")).toMatchObject([{ status: "pending" }]);
    expect(await memory.sessions.messages("s1")).toEqual([]);
    host.stop();
  });

  it("delivers a brief a detached tick left pending when the host attaches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xavier-host-"));
    const file = join(dir, "memory.db");
    let clock = T0;
    const openOnFile = () => {
      const sqlite = new DatabaseSync(file);
      open.push(sqlite);
      return {
        sqlite,
        memory: createMemory({
          attention: "personal",
          db: nodeSqlite(sqlite),
          now: () => clock,
          maintenance: "scheduled",
        }),
      };
    };
    try {
      const first = openOnFile();
      await first.memory.migrate();
      await first.memory.users.set("ana", { timezone: "UTC" });
      const mirror = attachPersonalAgent(first.memory, { user: "ana" });
      await first.memory.tasks.create("ana", {
        text: "Waiting for John's reply",
        body: "The cobalt detail stays in the row",
      });
      clock = new Date(clock.getTime() + HOUR);
      expect(await first.memory.tasks.run()).toMatchObject({ fired: 1, delivered: 0 });
      const pending = (await first.memory.notifications.list("ana"))[0]!;
      expect(pending.status).toBe("pending");
      mirror.stop();
      await first.memory.idle();
      open.splice(open.indexOf(first.sqlite), 1);
      first.sqlite.close();

      const second = openOnFile();
      const briefs: HostBrief[] = [];
      const host = await attachHost(second.memory, (brief) => {
        briefs.push(brief);
      });
      expect(briefs).toHaveLength(1);
      expect(briefs[0]!.notificationId).toBe(pending.id);
      expect(briefs[0]!.brief).toContain("Waiting for John's reply");
      expect(briefs[0]!.brief).toContain("cobalt detail");
      expect(await second.memory.notifications.list("ana")).toMatchObject([
        { id: pending.id, status: "delivered", messageId: null },
      ]);
      expect(await second.memory.sessions.messages("s1")).toEqual([]);
      host.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not turn implicit checks on unless attention is personal", async () => {
    const ledger = memoryWith();
    await ledger.memory.migrate();
    await ledger.memory.users.set("ana", { timezone: "UTC" });
    const briefs: HostBrief[] = [];
    const host = await attachHost(ledger.memory, (brief) => {
      briefs.push(brief);
    });
    await ledger.memory.tasks.create("ana", { text: "Waiting on the landlord", origin: "implicit" });
    ledger.advance(HOUR);
    expect(await ledger.memory.tasks.run()).toMatchObject({ checked: 0, fired: 0 });
    expect(briefs).toEqual([]);

    await ledger.memory.tasks.create("ana", { text: "Waiting for John's reply" });
    ledger.advance(HOUR);
    expect(await ledger.memory.tasks.run()).toMatchObject({ fired: 1, delivered: 1 });
    expect(briefs[0]!.brief).toContain("Waiting for John's reply");
    host.stop();
  });

  it("clips a long brief so the wake result still counts as fired", () => {
    const req = {
      job: { text: "x", id: "e1" },
      prompt: `${"word ".repeat(2000)}\nReturn JSON: {"status": "fired"}`,
      event: null,
    } as DueTask;
    const brief = agentBrief(req);
    expect(brief.length).toBeLessThanOrEqual(2000);
    expect(brief.startsWith("Brief for you, the agent.")).toBe(true);
    expect(brief).not.toContain("Return JSON");
    expect(brief.endsWith("…")).toBe(true);
  });

  async function session(scope: Scope = "write") {
    const ctx = memoryWith(memoryOptionsForCommand("mcp", undefined));
    await ctx.memory.migrate();
    await ctx.memory.users.set("ana", { timezone: "UTC" });
    const nudges: Nudge[] = [];
    const personal = attachPersonalAgent(ctx.memory, { user: "ana", scope });
    personal.subscribe((nudge) => nudges.push(nudge));
    const server = createMcpServer(ctx.memory, { user: "ana", scope });
    return { ...ctx, personal, nudges, server };
  }

  async function scopedBrief(scope: Scope, rule: string, fact: string, job: string, body: string): Promise<Nudge> {
    const { memory, advance, personal, nudges, server } = await session(scope);
    await memory.facts.add({ path: "peers/ana.md", user: "ana", content: rule, kind: "instruction" }, USER);
    await memory.facts.add({ path: "peers/ana.md", user: "ana", content: fact, kind: "attribute" }, USER);
    await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await resumePersonalSession(server, personal);
    await memory.tasks.create("ana", { text: job, body, deliverTo: "s1" });
    advance(HOUR);
    expect(await memory.tasks.run()).toMatchObject({ fired: 1, delivered: 1 });
    expect(nudges).toHaveLength(1);
    const stored = (await memory.notifications.list("ana"))[0]!;
    expect(stored.message).toContain(rule);
    expect(stored.message).toContain(fact);
    expect(stored.message).toContain(body);
    personal.stop();
    return nudges[0]!;
  }
});

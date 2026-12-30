import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { createMemory, type Memory } from "../../src/index.js";
import { claudeMemory, type ClaudeMemoryCommand } from "../../src/integrations/claude-memory.js";

describe("xavier/claude-memory", () => {
  let memory: Memory;
  let tool: (input: ClaudeMemoryCommand) => Promise<string>;
  const active = async () =>
    (await memory.browse({ user: "ana", status: "active" })).items.map((i) => `${i.path}: ${i.text}`).sort();

  beforeEach(async () => {
    memory = createMemory({ db: nodeSqlite(new DatabaseSync(":memory:")), maintenance: "scheduled" });
    await memory.migrate();
    tool = claudeMemory(memory, { user: "ana" });
  });

  it("creates, views, edits and inserts through the file commands", async () => {
    expect(
      await tool({
        command: "create",
        path: "/memories/people/ana.md",
        file_text: "## Attributes\n- Lives in Porto\n",
      }),
    ).toMatch(/created/);
    expect(await active()).toEqual(["people/ana.md: Lives in Porto"]);
    expect(await tool({ command: "view", path: "/memories" })).toMatch(/\t\/memories\/people\/ana\.md/);
    const view = await tool({ command: "view", path: "/memories/people/ana.md" });
    expect(view).toMatch(/^\s+\d+\t- Lives in Porto <!-- x:/m);

    expect(
      await tool({
        command: "str_replace",
        path: "/memories/people/ana.md",
        old_str: "Lives in Porto",
        new_str: "Lives in Lisbon",
      }),
    ).toMatch(/edited/);
    expect(
      await tool({ command: "str_replace", path: "/memories/people/ana.md", old_str: "Porto", new_str: "x" }),
    ).toMatch(/did not appear/);
    const lines = (await memory.read("people/ana.md", { user: "ana" })).split("\n").length;
    await tool({
      command: "insert",
      path: "/memories/people/ana.md",
      insert_line: lines,
      insert_text: "## Goals\n- Run a marathon",
    });
    expect(await active()).toEqual(["people/ana.md: Lives in Lisbon", "people/ana.md: Run a marathon"]);
  });

  it("explains a malformed file instead of saving it", async () => {
    const out = await tool({ command: "create", path: "/memories/topics/notes.md", file_text: "Ana likes tea" });
    expect(out).toMatch(/^Error: nothing was saved/);
    expect(out).toMatch(/bullets/);
    expect(await active()).toEqual([]);
  });

  it("renames and deletes by moving and archiving facts, never forgetting", async () => {
    await tool({ command: "create", path: "/memories/topics/chess.md", file_text: "## Goals\n- Learn the Sicilian\n" });
    expect(
      await tool({
        command: "rename",
        old_path: "/memories/topics/chess.md",
        new_path: "/memories/topics/openings.md",
      }),
    ).toMatch(/Renamed/);
    expect(await active()).toEqual(["topics/openings.md: Learn the Sicilian"]);
    expect(await tool({ command: "delete", path: "/memories/topics/openings.md" })).toMatch(/1 fact was archived/);
    expect(await active()).toEqual([]);
    expect((await memory.browse({ user: "ana", status: "archived" })).items).toHaveLength(1);
  });

  it("reads, changes and deletes nothing of another user's", async () => {
    const lead = { author: "lead", agentId: "claude" } as const;
    await memory.facts.add({ path: "peers/bob.md", user: "bob", content: "Lives in Porto", kind: "attribute" }, lead);
    const path = "/memories/peers/bob.md";
    const guess = (old_str: string) => tool({ command: "str_replace", path, old_str, new_str: "x" });
    const refused = await guess("Lives in Porto");
    expect(refused).toMatch(/^Error: .*belongs to bob/);
    expect(await guess("Lives in Rome")).toBe(refused);
    expect(await tool({ command: "insert", path, insert_line: 0, insert_text: "x" })).toBe(refused);
    expect(await tool({ command: "view", path })).toMatch(/does not exist/);
    expect(await tool({ command: "delete", path })).toMatch(/does not exist/);
    expect(await tool({ command: "rename", old_path: path, new_path: "/memories/topics/x.md" })).toMatch(
      /does not exist/,
    );
    expect((await memory.browse({ user: "bob", status: "active" })).items).toMatchObject([{ text: "Lives in Porto" }]);
  });

  it("cannot change or remove shared facts, but adds its own user's beside them", async () => {
    const lead = { author: "lead", agentId: "claude" } as const;
    await memory.facts.add({ path: "MEMORY.md", content: "Office closes at six", kind: "attribute" }, lead);
    const path = "/memories/MEMORY.md";
    expect(await tool({ command: "str_replace", path, old_str: "at six", new_str: "at noon" })).toMatch(
      /^Error: nothing was saved[\s\S]*shared by every user/,
    );
    expect(await tool({ command: "create", path, file_text: "## Attributes\n- Lives in Porto\n" })).toMatch(
      /^Error: nothing was saved[\s\S]*shared by every user/,
    );
    expect(
      await tool({ command: "str_replace", path, old_str: "- Office", new_str: "- Lives in Porto\n- Office" }),
    ).toMatch(/edited/);
    expect(await active()).toEqual(["MEMORY.md: Lives in Porto"]);
    expect(await memory.read("MEMORY.md", { user: "bob" })).toContain("Office closes at six");
  });

  it("adds beside a shared fact that spans lines", async () => {
    const lead = { author: "lead", agentId: "claude" } as const;
    await memory.facts.add({ path: "MEMORY.md", content: "Office closes\nat six", kind: "attribute" }, lead);
    const path = "/memories/MEMORY.md";
    expect(
      await tool({ command: "str_replace", path, old_str: "- Office", new_str: "- Lives in Porto\n- Office" }),
    ).toMatch(/edited/);
    expect(await active()).toEqual(["MEMORY.md: Lives in Porto"]);
  });

  it("hides another agent's notes about the user, but not its own", async () => {
    const note = (agentId: string) =>
      memory.facts.add(
        { path: `relationship/${agentId}.md`, user: "ana", content: `Notes of ${agentId}`, kind: "rapport" },
        { author: "lead", agentId },
      );
    await note("coach");
    await note("claude");
    const path = "/memories/relationship/coach.md";
    const own = "/memories/relationship/claude.md";
    for (const p of [path, `${path}/`]) expect(await tool({ command: "view", path: p })).toMatch(/does not exist/);
    expect(await tool({ command: "create", path, file_text: "## Rapport\n- x\n" })).toMatch(/does not exist/);
    expect(await tool({ command: "delete", path })).toMatch(/does not exist/);
    expect(await tool({ command: "rename", old_path: path, new_path: own })).toMatch(/does not exist/);
    expect(await tool({ command: "view", path: "/memories" })).not.toContain("coach");
    expect(await tool({ command: "view", path: own })).toContain("Notes of claude");
  });

  it("keeps working for a user merged into another id", async () => {
    await memory.users.merge("ana", "ana@example.com");
    const path = "/memories/peers/ana@example.com.md";
    await tool({ command: "create", path, file_text: "## Attributes\n- Lives in Porto\n" });
    expect(await tool({ command: "view", path })).toContain("Lives in Porto");
    expect(await tool({ command: "str_replace", path, old_str: "Porto", new_str: "Lisbon" })).toMatch(/edited/);
  });

  it("refuses paths outside /memories and what the user wrote", async () => {
    expect(await tool({ command: "view", path: "/etc/passwd" })).toMatch(/^Error: .*paths start with \/memories/);
    expect(await tool({ command: "view", path: "/memories/../x.md" })).toMatch(/^Error/);
    await memory.facts.add(
      { path: "people/ana.md", user: "ana", content: "Allergic to peanuts", kind: "attribute" },
      { author: "user" },
    );
    expect(await tool({ command: "delete", path: "/memories/people/ana.md" })).toMatch(/^Error/);
    expect(await active()).toEqual(["people/ana.md: Allergic to peanuts"]);
  });
});

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { mockModel } from "../../src/index.js";
import { benchDate, memoryBenchProvider } from "../../src/integrations/memorybench.js";

describe("xavier/memorybench", () => {
  it("reads the benchmarks' date formats", () => {
    expect(benchDate("1:56 pm on 8 May, 2023")!.toISOString()).toBe("2023-05-08T13:56:00.000Z");
    expect(benchDate("12:05 am on 1 January, 2024")!.toISOString()).toBe("2024-01-01T00:05:00.000Z");
    expect(benchDate("2023/05/20 (Sat) 02:21")!.toISOString()).toBe("2023-05-20T02:21:00.000Z");
    expect(benchDate("2023-05-20T10:00:00Z")!.toISOString()).toBe("2023-05-20T10:00:00.000Z");
    expect(benchDate("whenever")).toBeNull();
  });

  it("ingests sessions at their own dates, reviews them per speaker, and searches facts and transcripts", async () => {
    // Each speaker's log has their own lines as the user's.
    const reviewer = mockModel((req) =>
      req.messages[0]!.content.startsWith("Subject: Caroline.")
        ? {
            summary: "- Caroline adopted a dog",
            ops: [
              {
                op: "add_entry",
                text: "Adopted a dog named Rex on 2023-05-07",
                kind: "episode",
                from: ["m1"],
                confidence: "high",
              },
            ],
          }
        : {
            summary: "- Melanie paints",
            ops: [{ op: "add_entry", text: "Paints sunrises", kind: "attribute", from: ["m2"], confidence: "high" }],
          },
    );
    const provider = memoryBenchProvider({
      open: () => ({ db: nodeSqlite(new DatabaseSync(":memory:")) }),
      models: { reviewer },
    });
    await provider.initialize({ apiKey: "none" });
    const { documentIds } = await provider.ingest(
      [
        {
          sessionId: "s1",
          metadata: { date: "1:56 pm on 8 May, 2023" },
          messages: [
            { role: "user", speaker: "Caroline", content: "I adopted a dog yesterday, his name is Rex!" },
            { role: "assistant", speaker: "Melanie", content: "That's wonderful!" },
          ],
        },
      ],
      { containerTag: "conv-1" },
    );
    expect(documentIds).toEqual(["conv-1:s1"]);
    const progress: unknown[] = [];
    await provider.awaitIndexing({ documentIds }, "conv-1", (p) => progress.push(p));
    expect(progress).toEqual([{ completedIds: ["conv-1:s1"], failedIds: [], total: 1 }]);

    expect(reviewer.calls).toHaveLength(2);
    const results = await provider.search("What is the name of Caroline's dog?", { containerTag: "conv-1" });
    expect(results[0]).toMatchObject({ source: "entry", content: "Caroline: Adopted a dog named Rex on 2023-05-07" });
    expect((await provider.search("Who paints sunrises?", { containerTag: "conv-1" }))[0]).toMatchObject({
      content: "Melanie: Paints sunrises",
    });
    expect(results).toContainEqual(
      expect.objectContaining({
        source: "message",
        date: "2023-05-08",
        content: "Caroline: I adopted a dog yesterday, his name is Rex!",
      }),
    );
    const prompt = provider.prompts.answerPrompt("What is the dog's name?", results, "2023-06-01");
    expect(prompt).toContain("Today is 2023-06-01");
    expect(prompt).toMatch(/- \[2023-05-0\d\] Caroline: Adopted a dog named Rex/);

    await provider.clear("conv-1");
    expect(await provider.search("dog", { containerTag: "conv-1" })).toEqual([]);
  });

  it("reviews a conversation once for all the questions about it", async () => {
    const reviewer = mockModel(() => ({
      summary: "- Caroline adopted Rex",
      ops: [
        {
          op: "add_entry",
          text: "Caroline adopted a dog named Rex",
          kind: "episode",
          from: ["m1"],
          confidence: "high",
        },
      ],
    }));
    const provider = memoryBenchProvider({
      open: () => ({ db: nodeSqlite(new DatabaseSync(":memory:")) }),
      models: { reviewer },
    });
    const session = (id: string, text: string) => ({
      sessionId: id,
      metadata: { date: "1:56 pm on 8 May, 2023" },
      messages: [{ role: "user" as const, content: text }],
    });
    const ask = async (tag: string, sessions: ReturnType<typeof session>[]) => {
      const ids: string[] = [];
      for (const s of sessions) ids.push(...(await provider.ingest([s], { containerTag: tag })).documentIds);
      await provider.awaitIndexing({ documentIds: ids }, tag);
    };
    const conversation = [session("s1", "I adopted a dog, Rex!"), session("s2", "Rex loves the beach.")];
    await Promise.all([ask("q1", conversation), ask("q2", conversation)]);
    expect(reviewer.calls).toHaveLength(2); // one per session, not per question
    expect((await provider.search("Rex", { containerTag: "q2" }))[0]).toMatchObject({
      content: expect.stringContaining("Rex"),
    });

    await ask("q3", [session("s1", "I adopted a cat.")]); // a different conversation
    expect(reviewer.calls).toHaveLength(3);
    await provider.clear("q1");
    expect(await provider.search("Rex", { containerTag: "q2" })).not.toEqual([]);
  });
});

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import { createMemory, type Memory } from "../../src/index.js";
import { memoryRoutes, type Caller } from "../../src/integrations/http.js";

const USERS: Record<string, Caller> = { "token-ana": { user: "ana" }, "token-admin": { admin: true } };

const JSON_TYPE = { "content-type": "application/json" };

describe("xavier/http", () => {
  let memory: Memory;
  let routes: (request: Request) => Promise<Response | null>;
  let ids: Record<string, string>;
  const call = (path: string, token?: string, init: RequestInit = {}) =>
    routes(
      new Request(`https://app.test${path}`, {
        ...init,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(init.headers as Record<string, string>),
        },
      }),
    );

  beforeEach(async () => {
    memory = createMemory({ db: nodeSqlite(new DatabaseSync(":memory:")), maintenance: "scheduled" });
    await memory.migrate();
    routes = memoryRoutes(memory, { authorize: (r) => USERS[r.headers.get("authorization")?.slice(7) ?? ""] ?? null });
    ids = {
      porto: (
        await memory.facts.add(
          { path: "people/ana.md", user: "ana", content: "Lives in Porto", kind: "attribute" },
          { author: "user" },
        )
      ).id,
      chess: (
        await memory.facts.add(
          { path: "people/bo.md", user: "bo", content: "Plays chess", kind: "attribute" },
          { author: "user" },
        )
      ).id,
    };
  });

  it("leaves other paths to the app and refuses unknown callers", async () => {
    expect(await call("/api/other", "token-ana")).toBeNull();
    expect((await call("/memory/facts"))!.status).toBe(401);
    expect((await call("/memory/nope", "token-ana"))!.status).toBe(404);
  });

  it("shows a user only their own memory", async () => {
    const res = await call("/memory/facts", "token-ana");
    expect(res!.status).toBe(200);
    expect(((await res!.json()) as any).items.map((i: any) => i.text)).toEqual(["Lives in Porto"]);
    expect((await call("/memory/facts?user=bo", "token-ana"))!.status).toBe(403);
    expect((await call(`/memory/facts/${ids.chess}/explain`, "token-ana"))!.status).toBe(404);
    expect(
      (await call(`/memory/facts/${ids.chess}/forget`, "token-ana", { method: "POST", headers: JSON_TYPE }))!.status,
    ).toBe(404);
    expect((await call("/memory/users", "token-ana"))!.status).toBe(403);
    const one = (await (await call(`/memory/facts/${ids.porto}/explain`, "token-ana"))!.json()) as any;
    expect(one.entry.content).toBe("Lives in Porto");
    expect(one.text).toBeUndefined();
  });

  it("serves files, stats and the export", async () => {
    expect(await (await call("/memory/files", "token-ana"))!.json()).toEqual({ paths: ["people/ana.md"] });
    const file = await call("/memory/files/people/ana.md", "token-ana");
    expect(file!.headers.get("content-type")).toContain("text/markdown");
    expect(await file!.text()).toContain("Lives in Porto");
    expect((await call("/memory/files/people/bo.md", "token-ana"))!.status).toBe(404);
    expect(((await (await call("/memory/stats", "token-ana"))!.json()) as any).entries.byKind).toEqual({
      attribute: 1,
    });
    expect(((await (await call("/memory/export", "token-ana"))!.json()) as any).files).toHaveLength(1);
  });

  it("changes nothing without a JSON content type, which another site's form cannot send", async () => {
    const forget = async (type: string, body: string) =>
      (await call("/memory/forget", "token-ana", { method: "POST", headers: { "content-type": type }, body }))?.status;
    expect(await forget("application/x-www-form-urlencoded", "a=b")).toBe(400);
    expect(await forget("text/plain", "{}")).toBe(400);
    expect(await forget("application/json", "not json")).toBe(400);
    const one = await call(`/memory/facts/${ids.porto}/forget`, "token-ana", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(one?.status).toBe(400);
    expect((await memory.browse({ user: "ana" })).items).toHaveLength(1);
    expect(await forget("application/json; charset=utf-8", "{}")).toBe(200);
    expect((await memory.browse({ user: "ana" })).items).toHaveLength(0);
  });

  it("forgets as the user, and lets an admin see every user and the receipts", async () => {
    const res = await call(`/memory/facts/${ids.porto}/forget`, "token-ana", { method: "POST", headers: JSON_TYPE });
    expect(((await res!.json()) as any).entryIds).toEqual([ids.porto]);
    expect(((await (await call("/memory/users", "token-admin"))!.json()) as any).items.map((s: any) => s.id)).toContain(
      "bo",
    );
    const forgot = await call("/memory/forget", "token-admin", {
      method: "POST",
      headers: JSON_TYPE,
      body: JSON.stringify({ user: "bo" }),
    });
    expect(forgot!.status).toBe(200);
    const receipts = ((await (await call("/memory/erasures", "token-admin"))!.json()) as any).items;
    expect(receipts.map((r: any) => r.requestedVia)).toEqual(["api", "admin"]);
    expect((await call("/memory/export", "token-admin"))!.status).toBe(400);
  });
});

import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { nodeSqlite } from "../../src/adapters/node-sqlite.js";
import type { Scope } from "../../src/agent/tools.js";
import { httpServer } from "../../src/cli/serve.js";
import { createMemory } from "../../src/index.js";
import manifest from "../../package.json" with { type: "json" };

const TOKEN = "a-token-for-this-test";
const AUTH = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

describe("xavier serve", () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  const serve = async (scope: Scope) => {
    const memory = createMemory({ db: nodeSqlite(new DatabaseSync(":memory:")), maintenance: "scheduled" });
    await memory.migrate();
    await memory.facts.add(
      { path: "peers/bob.md", user: "bob", content: "Lives in Porto", kind: "attribute" },
      { author: "user" },
    );
    const server = httpServer(memory, { user: "ana", token: TOKEN, scope });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    close = () => void server.close();
    return { memory, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };

  it.each(["read", "propose"] as const)("does not open every user's memory to a %s token", async (scope) => {
    const { memory, url } = await serve(scope);
    expect((await fetch(`${url}/memory/export?user=bob`, { headers: AUTH })).status).toBe(403);
    const body = JSON.stringify({ user: "bob" });
    expect((await fetch(`${url}/memory/forget`, { method: "POST", headers: AUTH, body })).status).toBe(403);
    expect((await memory.browse({ user: "bob" })).items).toHaveLength(1);
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect((await fetch(`${url}/mcp`, { method: "POST", headers: AUTH, body: ping })).status).toBe(200);
  });

  it("serves /memory to the owner's own agent", async () => {
    const { url } = await serve("write");
    expect((await fetch(`${url}/memory/export?user=bob`, { headers: AUTH })).status).toBe(200);
    expect((await fetch(`${url}/other`, { headers: AUTH })).status).toBe(404);
  });

  it("tells MCP clients the installed version", async () => {
    const { url } = await serve("write");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const res = await fetch(`${url}/mcp`, { method: "POST", headers: AUTH, body });
    expect(await res.json()).toMatchObject({ result: { serverInfo: { name: "xavier", version: manifest.version } } });
  });

  it("refuses a request without the token before its body arrives, and one that is too large", async () => {
    const { url } = await serve("write");
    const endless = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(1024)) });
    const init = { method: "POST", body: endless, duplex: "half" } as RequestInit;
    expect((await fetch(`${url}/mcp`, init)).status).toBe(401);
    const big = "x".repeat(32 * 1024 * 1024);
    expect((await fetch(`${url}/mcp`, { method: "POST", headers: AUTH, body: big })).status).toBe(413);
  });
});

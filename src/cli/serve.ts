import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SCOPES, type Scope } from "../agent/tools.js";
import type { Memory } from "../core/memory.js";
import { memoryRoutes } from "../integrations/http.js";
import { createMcpServer } from "../integrations/mcp.js";
import { attachPersonalAgent, type PersonalAgent } from "../integrations/personal.js";
import { fail, VERSION } from "./open.js";

const MAX_BODY = 4 * 1024 * 1024;
const MAX_DISCARD = 64 * 1024 * 1024;

export async function runServe(
  memory: Memory,
  subject: string,
  values: { port?: string; scope?: string },
): Promise<number> {
  const token = process.env.XAVIER_TOKEN;
  if (!token || token.length < 16) return fail("set XAVIER_TOKEN (16+ characters); requests send it as a bearer token");
  const port = Number(values.port ?? 8787);
  const scope = (values.scope ?? "write") as Scope;
  if (!SCOPES.includes(scope)) return fail(`--scope is one of ${SCOPES.join(", ")}`);
  const personal = attachPersonalAgent(memory, { user: subject, scope });
  const server = httpServer(memory, { user: subject, token, scope, personal });
  const served = scope === "write" ? "/memory and /mcp" : "/mcp (/memory needs --scope write)";
  server.listen(port, "127.0.0.1", () => console.error(`Serving on http://127.0.0.1:${port}${served}`));
  await new Promise<void>((resolve) => {
    const close = () => server.close(() => resolve());
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  });
  personal.stop();
  return 0;
}

/**
 * `/mcp` for one user, and `/memory` as an admin. The token opens both, so `/memory` is served only
 * with `write`: a client given less must not reach every user's memory over HTTP (I15).
 */
export function httpServer(
  memory: Memory,
  opts: { user: string; token: string; scope: Scope; personal?: PersonalAgent },
): Server {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  const expected = digest(`Bearer ${opts.token}`);
  const routes = memoryRoutes(memory, { authorize: () => ({ admin: true }) });
  const mcp = createMcpServer(memory, { ...opts, version: VERSION });
  return createServer((req, res) => {
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
      refuse(res, 401, "unauthorized");
      return;
    }
    void respond(req, res, async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/mcp") return mcp.fetch(request);
      if (opts.scope !== "write") return new Response("only /mcp is served below --scope write", { status: 403 });
      return (await routes(request)) ?? new Response("not found", { status: 404 });
    });
  });
}

function refuse(res: ServerResponse, status: number, why: string): void {
  res.writeHead(status, { connection: "close" });
  res.end(why);
}

async function respond(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (request: Request) => Promise<Response>,
): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).length;
      if (size > MAX_DISCARD) break;
      if (size > MAX_BODY) chunks.length = 0;
      else chunks.push(chunk as Buffer);
    }
    if (size > MAX_BODY) {
      refuse(res, 413, "body too large");
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const body = chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined;
    const response = await handler(
      new Request(`http://${req.headers.host ?? "127.0.0.1"}${req.url ?? "/"}`, { method: req.method, headers, body }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
      const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      const abort = () => {
        void reader.cancel();
      };
      res.on("close", abort);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(Buffer.from(value))) await new Promise((resolve) => res.once("drain", resolve));
        }
      } catch {
        return;
      } finally {
        res.off("close", abort);
        if (!res.writableEnded) res.end();
      }
      return;
    }
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}

import {
  AuthorityError,
  ConflictError,
  DuplicateError,
  NotFoundError,
  ValidationError,
  XavierError,
} from "../core/errors.js";
import type { Memory } from "../core/memory.js";
import type { Actor, EntryStatus, Kind } from "../core/types.js";

/** Who is calling: one user (a "what we know about you" page) or an admin console. */
export type Caller = { user: string } | { admin: true };

export interface HttpOptions {
  /** Decides who the request is from; `null` answers 401. Check a session cookie or token here. */
  authorize(request: Request): Promise<Caller | null> | Caller | null;
  /** Where the routes live. Default `/memory`. */
  prefix?: string;
}

/**
 * `const routes = memoryRoutes(memory, { authorize })`, then `(await routes(request)) ?? next()`.
 * Returns `null` for paths outside the prefix, so it composes with the app's own routes.
 *
 * - `GET  /users` (admin): users with counts.
 * - `GET  /facts?user&kind&status&author&agentId&path&query&cursor&limit`: items, newest first.
 * - `GET  /facts/:id/explain`: the fact, its history, signals and origin messages.
 * - `POST /facts/:id/forget`: hard-deletes it and what was built on it.
 * - `GET  /stats?user`, `GET /files?user`, `GET /files/<path>?user` (Markdown), `GET /export?user`.
 * - `GET  /inferences?user`, `POST /inferences/:id/confirm`, `POST /inferences/:id/reject`.
 * - `POST /forget` `{user}`: everything about the user. `GET /erasures` (admin): receipts.
 *
 * Every `POST` needs `content-type: application/json`, so another site's form cannot send one.
 *
 * A user caller only ever sees and changes its own memory; its actions are the user's.
 */
export function memoryRoutes(memory: Memory, opts: HttpOptions): (request: Request) => Promise<Response | null> {
  const prefix = (opts.prefix ?? "/memory").replace(/\/$/, "");
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return null;
    const route = url.pathname.slice(prefix.length).split("/").filter(Boolean).map(decodeURIComponent);
    try {
      const caller = await opts.authorize(request);
      if (!caller) return json({ error: "unauthorized", message: "sign in first" }, 401);
      return await handle(memory, caller, request.method, route, url.searchParams, request);
    } catch (err) {
      return failure(err);
    }
  };
}

async function handle(
  memory: Memory,
  caller: Caller,
  method: string,
  route: string[],
  q: URLSearchParams,
  request: Request,
): Promise<Response> {
  const admin = "admin" in caller;
  const actor: Actor = admin ? { author: "app" } : { author: "user" };
  const requestedVia = admin ? "admin" : "api";
  const subjectOf = (asked: string | null | undefined): string | undefined => {
    if (admin) return asked ?? undefined;
    if (asked && asked !== caller.user) throw new AuthorityError("this caller can only see its own user");
    return caller.user;
  };
  const needSubject = (asked: string | null | undefined) => {
    const s = subjectOf(asked);
    if (!s) throw new ValidationError(["user is required"]);
    return s;
  };
  const owned = async (id: string) => {
    const entry = await memory.facts.get(id);
    if (!entry) throw new NotFoundError(`entry ${id}`);
    if (!admin) {
      const own = await memory.users.get(caller.user);
      if (entry.user !== (own.mergedInto ?? own.id)) throw new NotFoundError(`entry ${id}`);
    }
    return entry;
  };
  const get = method === "GET";
  const post = method === "POST";
  const [head, id, action, ...rest] = route;
  if (post && !/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? ""))
    throw new ValidationError(["send POST requests with content-type: application/json"]);
  const limit = q.has("limit") ? Number(q.get("limit")) : undefined;

  if (get && head === "users" && !id) {
    if (!admin) throw new AuthorityError("only an admin lists users");
    return json(await memory.users.list({ query: q.get("query") ?? undefined, cursor: q.get("cursor"), limit }));
  }
  if (get && head === "facts" && !id) {
    return json(
      await memory.browse({
        user: subjectOf(q.get("user")),
        path: q.get("path") ?? undefined,
        kind: (q.get("kind") ?? undefined) as Kind | undefined,
        status: (q.get("status") ?? undefined) as EntryStatus | undefined,
        author: (q.get("author") ?? undefined) as Actor["author"] | undefined,
        agentId: q.get("agentId") ?? undefined,
        query: q.get("query") ?? undefined,
        cursor: q.get("cursor"),
        limit,
      }),
    );
  }
  if (head === "facts" && id && !rest.length) {
    if (get && action === "explain") {
      await owned(id);
      const explanation = Object.fromEntries(Object.entries(await memory.explain(id)).filter(([k]) => k !== "text"));
      return json(explanation);
    }
    if (post && action === "forget") {
      await owned(id);
      return json(await memory.forget(id, { requestedVia }));
    }
  }
  if (get && head === "stats" && !id) return json(await memory.stats({ user: subjectOf(q.get("user")) ?? null }));
  if (get && head === "files") {
    const subject = needSubject(q.get("user"));
    const paths = await memory.paths(subject);
    if (!id) return json({ paths });
    const path = route.slice(1).join("/");
    if (!paths.includes(path)) throw new NotFoundError(`file ${path}`);
    const content = await memory.read(path, { user: path.startsWith("peers/") ? undefined : subject });
    return new Response(content, { headers: { "content-type": "text/markdown; charset=utf-8" } });
  }
  if (get && head === "export" && !id)
    return json({ files: await memory.export({ user: needSubject(q.get("user")) }) });
  if (head === "inferences") {
    if (get && !id) return json({ items: await memory.inferences.list(needSubject(q.get("user")), { limit }) });
    if (post && id && !rest.length && (action === "confirm" || action === "reject")) {
      await owned(id);
      return json(await memory.inferences[action](id, { actor }));
    }
  }
  if (post && head === "forget" && !id) {
    const body = (await request.json().catch(() => null)) as { user?: unknown } | null;
    if (!body) throw new ValidationError(["send a JSON body"]);
    const subject = needSubject(typeof body.user === "string" ? body.user : undefined);
    return json(await memory.forget({ user: subject }, { requestedVia }));
  }
  if (get && head === "erasures" && !id) {
    if (!admin) throw new AuthorityError("only an admin lists erasures");
    return json({ items: await memory.erasures() });
  }
  return json({ error: "not_found", message: `no route for ${method} ${route.join("/") || "/"}` }, 404);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

function failure(err: unknown): Response {
  if (err instanceof ValidationError) return json({ error: err.code, message: err.message, issues: err.issues }, 400);
  if (err instanceof NotFoundError) return json({ error: err.code, message: err.message }, 404);
  if (err instanceof AuthorityError) return json({ error: err.code, message: err.message }, 403);
  if (err instanceof ConflictError || err instanceof DuplicateError)
    return json({ error: err.code, message: err.message }, 409);
  if (err instanceof XavierError) return json({ error: err.code, message: err.message }, 400);
  return json({ error: "internal", message: "something went wrong" }, 500);
}

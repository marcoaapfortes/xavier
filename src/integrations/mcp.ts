import type { Memory } from "../core/memory.js";
import type { PersonalAgent } from "./personal.js";
import type { MemoryTool, Scope } from "../agent/tools.js";

export interface McpOptions {
  user: string;
  /** Default: "mcp". */
  agentId?: string;
  /**
   * Default: "read". A third-party agent gets read or propose unless the owner grants
   * more (§3.6); give "write" only to an agent that talks to the user directly.
   */
  scope?: Scope;
  name?: string;
  version?: string;
  /**
   * When set, `GET` is the session stream: briefs for the agent are written as
   * `notifications/xavier/nudge` events while it is open (§5.3). Without it, `GET` is refused.
   */
  personal?: PersonalAgent;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpServer {
  /** One message or a batch. Notifications get no response (`null`). */
  handle(message: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null>;
  /** Streamable HTTP: POST a JSON-RPC message, get JSON back. `GET` streams nudges when a personal agent is attached. */
  fetch(request: Request): Promise<Response>;
  /** True once `initialize` has succeeded. The CLI delivers pending briefs after that response is written. */
  readonly initialized: boolean;
}

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export function createMcpServer(memory: Memory, opts: McpOptions): McpServer {
  const agent = memory.forAgent({
    agentId: opts.agentId ?? "mcp",
    user: opts.user,
    scope: opts.scope ?? "read",
    includeWrite: true,
  });
  const tools = new Map<string, MemoryTool>(agent.tools.map((t) => [t.name, t]));
  let initialized = false;

  const one = async (msg: unknown): Promise<JsonRpcResponse | null> => {
    if (!isRequest(msg)) return error(null, INVALID_REQUEST, "not a JSON-RPC 2.0 request");
    const id = msg.id ?? null;
    const notification = msg.id === undefined;
    try {
      const result = await dispatch(msg);
      return notification ? null : { jsonrpc: "2.0", id, result };
    } catch (err) {
      if (notification) return null;
      if (err instanceof RpcError) return error(id, err.code, err.message);
      return error(id, INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
    }
  };

  const dispatch = async (msg: JsonRpcRequest): Promise<unknown> => {
    const params = msg.params ?? {};
    switch (msg.method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : MCP_PROTOCOL_VERSIONS[0];
        initialized = true;
        const instructions =
          agent.scope === "write"
            ? await memory.prompt({ user: opts.user, includeWrite: true })
            : `${agent.skill.trimEnd()}\n\n${await agent.brief("")}`;
        return {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: opts.name ?? "xavier", version: opts.version ?? "0.0.0" },
          instructions,
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: [...tools.values()].map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters,
            ...(t.name === "memory_forget" ? { annotations: { destructiveHint: true } } : {}),
          })),
        };
      case "tools/call": {
        const t = typeof params.name === "string" ? tools.get(params.name) : undefined;
        if (!t) throw new RpcError(INVALID_PARAMS, `unknown tool: ${String(params.name)}`);
        try {
          const text = await t.execute(params.arguments ?? {});
          return { content: [{ type: "text", text }], isError: false };
        } catch (err) {
          return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
        }
      }
      default:
        if (msg.method.startsWith("notifications/")) return {};
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${msg.method}`);
    }
  };

  const handle = async (message: unknown) => {
    if (Array.isArray(message)) {
      if (!message.length) return error(null, INVALID_REQUEST, "empty batch");
      const out = (await Promise.all(message.map(one))).filter((r): r is JsonRpcResponse => r !== null);
      return out.length ? out : null;
    }
    return one(message);
  };

  return {
    handle,
    get initialized() {
      return initialized;
    },
    async fetch(request) {
      if (request.method === "GET")
        return opts.personal
          ? nudgeStream(opts.personal)
          : new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
      if (request.method !== "POST")
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json(error(null, PARSE_ERROR, "invalid JSON"));
      }
      const result = await handle(body);
      return result === null ? new Response(null, { status: 202 }) : json(result);
    },
  };
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function isRequest(msg: unknown): msg is JsonRpcRequest {
  if (typeof msg !== "object" || msg === null) return false;
  const m = msg as Record<string, unknown>;
  return (
    m.jsonrpc === "2.0" &&
    typeof m.method === "string" &&
    (m.params === undefined || (typeof m.params === "object" && m.params !== null))
  );
}

function error(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
}

function nudgeStream(personal: PersonalAgent): Response {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      unsubscribe = personal.subscribe((nudge) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(nudge)}\n\n`));
        } catch {
          open = false;
        }
      });
      try {
        await personal.connect();
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      open = false;
      unsubscribe?.();
      personal.disconnect();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

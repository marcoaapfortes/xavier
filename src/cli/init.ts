import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { CliValues } from "./commands.js";
import { fail } from "./open.js";

const SERVER = { command: "npx", args: ["-y", "xavier", "mcp"] };
const NEXT_STEPS = `
Next steps:
  1. Restart the client so it starts the xavier MCP server.
  2. Tell it something about yourself, then ask about it in a new chat.
  3. Optional: add OPENROUTER_API_KEY or ANTHROPIC_API_KEY to the server's "env" to review memory in the background.`;

interface Target {
  client: string;
  file: string;
  found: boolean;
}

/** Adds the Xavier MCP server to client configs. Opens no database; entries already there are left as they are. */
export function runInit(values: Pick<CliValues, "client" | "config" | "dry-run">): number {
  const clients = clientTargets(homedir());
  const choice = values.client ?? "all";
  const names = [...clients.map((c) => c.client), "all"];
  if (!names.includes(choice)) return fail(`--client is one of ${names.join(", ")}`);
  const targets = values.config
    ? [{ client: "config", file: resolve(values.config) }]
    : clients.filter((c) => (choice === "all" ? c.found : c.client === choice));
  if (!targets.length) return fail("no MCP client found; name one with --client, or a file with --config <path>");

  const dryRun = values["dry-run"] ?? false;
  let failed = 0;
  for (const { client, file } of targets) {
    try {
      console.log(`${client}: ${addServer(file, dryRun)} ${file}`);
    } catch (err) {
      failed += fail(`${client}: ${file} left unchanged: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!dryRun && failed < targets.length) console.log(NEXT_STEPS);
  return failed ? 1 : 0;
}

function clientTargets(home: string): Target[] {
  const user = join(home, ".claude.json");
  const project = join(process.cwd(), ".mcp.json");
  const code = !existsSync(user) && existsSync(project) ? project : user;
  const support = process.platform === "darwin" ? join("Library", "Application Support") : ".config";
  const desktop = join(home, support, "Claude", "claude_desktop_config.json");
  const cursor = join(home, ".cursor", "mcp.json");
  return [
    { client: "claude-code", file: code, found: existsSync(code) },
    { client: "claude-desktop", file: desktop, found: existsSync(dirname(desktop)) },
    { client: "cursor", file: cursor, found: existsSync(dirname(cursor)) },
  ];
}

function addServer(file: string, dryRun: boolean): string {
  const exists = existsSync(file);
  const text = exists ? readFileSync(file, "utf8") : "";
  const config: unknown = text.trim() ? JSON.parse(text) : {};
  if (!isObject(config)) throw new Error("it is not a JSON object");
  const servers = config.mcpServers ?? {};
  if (!isObject(servers)) throw new Error('"mcpServers" is not an object');
  if ("xavier" in servers) return "already has a xavier server in";
  if (dryRun) return "would add xavier to";

  const target = exists ? realpathSync(file) : file;
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  const next = { ...config, mcpServers: { ...servers, xavier: SERVER } };
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {
    mode: exists ? statSync(target).mode & 0o777 : 0o600,
  });
  renameSync(temporary, target);
  return "added xavier to";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

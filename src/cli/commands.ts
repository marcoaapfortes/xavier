import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { SCOPES, type Scope } from "../agent/tools.js";
import type { Memory } from "../core/memory.js";
import { mirror, sync as syncFolder } from "../integrations/fs-mirror.js";
import { createMcpServer } from "../integrations/mcp.js";
import { attachPersonalAgent, resumePersonalSession } from "../integrations/personal.js";
import { migrationSql } from "../storage/migrate.js";
import { fail, VERSION } from "./open.js";
import { runServe } from "./serve.js";

export interface CliValues {
  db?: string;
  user?: string;
  scope?: string;
  port?: string;
  out?: string;
  once?: boolean;
  confirm?: string;
  client?: string;
  config?: string;
  "dry-run"?: boolean;
}

export function printMigrations(dialect: string): number {
  if (dialect !== "postgres" && dialect !== "sqlite") return fail("--sql is postgres or sqlite");
  console.log(migrationSql(dialect));
  return 0;
}

export async function runCommand(
  command: string,
  arg: string | undefined,
  values: CliValues,
  subject: string,
  memory: Memory,
  usage: string,
): Promise<number> {
  switch (command) {
    case "migrate": {
      const result = await memory.migrate();
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    case "mcp":
      return runMcp(memory, subject, values);
    case "mirror":
      return runMirror(memory, subject, arg, values);
    case "serve":
      return runServe(memory, subject, values);
    case "status": {
      const stats = await memory.stats({ user: values.user ?? null });
      const next = await memory.next();
      console.log(JSON.stringify({ ...stats, nextMaintenanceAt: next?.toISOString() ?? null }, null, 2));
      return 0;
    }
    case "tick": {
      const result = await memory.tick();
      console.log(
        JSON.stringify(
          {
            reviews: result.reviews.length,
            tidies: result.tidies.map((g) => g.status),
            tasks: result.tasks,
            embedded: result.embedded,
          },
          null,
          2,
        ),
      );
      return 0;
    }
    case "export": {
      const files = await memory.export({ user: subject });
      if (!values.out) {
        for (const f of files) console.log(`# ${f.path}\n\n${f.content}\n`);
        return 0;
      }
      for (const f of files) {
        const full = join(values.out, f.path);
        mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
        writeFileSync(full, f.content, { mode: 0o600 });
      }
      console.error(`Wrote ${files.length} files to ${values.out}`);
      return 0;
    }
    case "forget": {
      if (arg) {
        const { receipt } = await memory.forget(arg, { requestedVia: "admin" });
        console.log(JSON.stringify(receipt, null, 2));
        return 0;
      }
      if (!values.user) return fail("forget needs a fact id, or --user <id> --confirm <id>");
      if (values.confirm !== values.user)
        return fail(
          `this deletes everything about ${values.user} for good. Type the user id back to confirm: --confirm ${values.user}`,
        );
      const { receipt } = await memory.forget({ user: values.user }, { requestedVia: "admin" });
      console.log(JSON.stringify(receipt, null, 2));
      return 0;
    }
    case "tasks": {
      for (const job of await memory.tasks.list(subject, { all: true })) {
        const when = job.stoppedAt
          ? `stopped (${job.stopReason})`
          : job.nextCheckAt
            ? `next ${job.nextCheckAt}`
            : "waiting";
        console.log(`${job.id}  ${job.kind}  ${when}  ${job.text}`);
      }
      return 0;
    }
    default:
      return fail(`unknown command ${command}\n\n${usage}`);
  }
}

async function runMcp(memory: Memory, subject: string, values: CliValues): Promise<number> {
  const scope = (values.scope ?? "write") as Scope;
  if (!SCOPES.includes(scope)) return fail(`--scope is one of ${SCOPES.join(", ")}`);
  const personal = attachPersonalAgent(memory, { user: subject, scope });
  const server = createMcpServer(memory, { user: subject, scope, agentId: "mcp", version: VERSION });
  const write = lineWriter();
  const unlisten = personal.subscribe((nudge) => write(nudge));
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      continue;
    }
    const response = await server.handle(message);
    if (response) write(response);
    await resumePersonalSession(server, personal);
  }
  unlisten();
  personal.stop();
  await memory.idle();
  return 0;
}

async function runMirror(memory: Memory, subject: string, arg: string | undefined, values: CliValues): Promise<number> {
  if (!arg) return fail("mirror needs a folder: xavier mirror ~/memory");
  const opts = {
    dir: arg,
    user: subject,
    onSync: (r: Awaited<ReturnType<typeof syncFolder>>) => {
      for (const [what, paths] of [
        ["saved", r.saved],
        ["wrote", r.written],
        ["restored", r.restored],
        ["removed", r.removed],
        ["conflict", r.conflicts],
      ] as const) {
        for (const p of paths) console.error(`${what} ${p}`);
      }
      for (const r2 of r.rejected) console.error(`not saved ${r2.path}: ${r2.issues.join("; ")}`);
    },
    onError: (err: unknown) => console.error(err instanceof Error ? err.message : err),
  };
  const personal = attachPersonalAgent(memory, { user: subject });
  if (values.once) {
    await syncFolder(memory, opts);
    personal.stop();
    return 0;
  }
  console.error(`Mirroring ${subject}'s memory in ${arg}. Ctrl-C to stop.`);
  const w = mirror(memory, opts);
  process.once("SIGINT", () => w.stop());
  process.once("SIGTERM", () => w.stop());
  await w.done;
  personal.stop();
  return 0;
}

function lineWriter(): (value: unknown) => void {
  let chain = Promise.resolve();
  return (value) => {
    const line = `${JSON.stringify(value)}\n`;
    chain = chain.then(() => {
      process.stdout.write(line);
    });
  };
}

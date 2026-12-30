#!/usr/bin/env node

import { parseArgs } from "node:util";
import { printMigrations, runCommand } from "./cli/commands.js";
import { runInit } from "./cli/init.js";
import { embedderFromEnv, openMemory } from "./cli/local.js";
import { fail, VERSION } from "./cli/open.js";
import { memoryOptionsForCommand } from "./integrations/personal.js";

const USAGE = `xavier: memory for AI agents

Usage: xavier <command> [options]

Commands:
  init                  Add Xavier to the MCP config of Claude Code, Claude Desktop and Cursor
  mcp                   MCP server over stdio, for Claude Desktop, Claude Code or Cursor
  mirror <dir>          Keep a folder of Markdown in sync with memory (--once for one pass)
  serve                 HTTP routes at /memory and MCP at /mcp; needs XAVIER_TOKEN
  status                Counts, and when maintenance is next due
  tick                  One maintenance pass: reviews, tidying, due tasks (for cron)
  export                Print the Markdown view, or write it with --out <dir>
  forget <id>           Hard-delete one fact; --user <id> --confirm <id> deletes everything about a user
  tasks                 List reminders, waits and routines
  migrate               Create or upgrade the tables; --sql postgres|sqlite prints the SQL instead

Options:
  -v, --version         Print the installed version
  --db <where>          A file, or a postgres:// or libsql:// URL ($XAVIER_DB_TOKEN is its token).
                        Default $XAVIER_DB, then ~/.xavier/memory.db
  --user <id>           Whose memory. Default $XAVIER_USER, then "me"
  --scope <scope>       mcp, serve: read, propose or write (default write: it is your own agent).
                        read is told a check is due, without the brief
  --client <client>     init: claude-code, claude-desktop, cursor or all (default all: each one found)
  --config <path>       init: write this MCP config file instead of looking for clients
  --dry-run             init: show what would change, write nothing
  --port <n>            serve: default 8787, on 127.0.0.1
  --out <dir>           export: write files instead of printing
  --proactive <mode>    mcp, mirror, serve: off, explicit-only or implicit.
                        Default: personal attention, which is implicit unless this or
                        $XAVIER_PROACTIVE is set

mcp, mirror and serve keep a timer. A due check is a brief for the agent, sent as an MCP
notification (notifications/xavier/nudge). Xavier does not write the sentence the person
hears. With no client connected — mirror never has one — the brief stays a pending row
until the next mcp or serve session on the same database. A read scope gets the nudge
without that brief; write and propose get it in full.

With OPENROUTER_API_KEY or ANTHROPIC_API_KEY set, conversations are reviewed and memory
is gardened in the background ($XAVIER_MODEL, default anthropic/claude-haiku-5.5 on
OpenRouter, claude-haiku-5-5 on Anthropic). Any OpenAI-compatible server works too, Ollama
included: set XAVIER_MODEL and OPENAI_API_KEY or OPENAI_BASE_URL.

Search also matches meaning when the environment has an embedder: VOYAGE_API_KEY,
AI_GATEWAY_API_KEY (Vercel), OPENROUTER_API_KEY or OPENAI_API_KEY, else bge-small
in-process if @huggingface/transformers is installed. XAVIER_EMBED picks one (transformers,
ollama, openai, voyage) or turns it off; XAVIER_EMBED_MODEL and XAVIER_EMBED_DIMS pick the
model and its size.`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: "string" },
      user: { type: "string" },
      scope: { type: "string" },
      port: { type: "string" },
      out: { type: "string" },
      once: { type: "boolean" },
      confirm: { type: "string" },
      client: { type: "string" },
      config: { type: "string" },
      "dry-run": { type: "boolean" },
      proactive: { type: "string" },
      sql: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  const [command, arg] = positionals;
  if (!command || values.help || command === "help") {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  if (command === "init") return runInit(values);
  if (command === "migrate" && values.sql !== undefined) return printMigrations(values.sql);
  const subject = values.user ?? process.env.XAVIER_USER ?? "me";
  const embed = await embedderFromEnv();
  let host: ReturnType<typeof memoryOptionsForCommand>;
  try {
    host = memoryOptionsForCommand(command, values.proactive ?? process.env.XAVIER_PROACTIVE);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  const options = { ...(values.db ? { db: values.db } : {}), embed };
  try {
    const memory = await openMemory({ attention: "ledger", ...host, ...options, autoMigrate: command !== "migrate" });
    return await runCommand(command, arg, values, subject, memory, USAGE);
  } finally {
    await embed?.close?.();
  }
}

process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name !== "ExperimentalWarning") console.error(warning.message);
});

const done = (code: number) => {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 5_000).unref();
};
void main(process.argv.slice(2)).then(done, (err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  done(1);
});

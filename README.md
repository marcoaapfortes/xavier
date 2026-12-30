<h1 align="center">Xavier</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/xavier"><img src="https://img.shields.io/npm/v/xavier?style=flat&color=111" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/license-MIT-111?style=flat" alt="License: MIT" />
  <img src="https://img.shields.io/badge/Node%20%7C%20Bun%20%7C%20Cloudflare%20Workers-111?style=flat" alt="Runs on Node, Bun and Cloudflare Workers" />
</p>

<h2 align="center">Proactive memory for personal AI agents</h2>

<p align="center">
  Xavier is a TypeScript library that gives your personal AI agent a proactive memory.<br />
  It remembers what you say, and speaks when something matters.
</p>

<h3 align="center"><a href="#getting-started"><ins>Get started</ins></a> &nbsp;·&nbsp; <a href="https://github.com/marcoaapfortes/xavier"><ins>Star on GitHub</ins></a></h3>

<br />

> **You:** Yeah... me and Sara actually got married on a beach like that. June 14, nine years ago.<br />
> **Agent:** A beach wedding? Okay, I need the whole story.
>
> *The next June*
>
> **Agent:** Three days until you and Sara hit ten years. Ten! Got something planned?

You never asked for a reminder. It remembered the date and brought it up in time.

Most memory systems wait to be asked. With Xavier, your agent knows what to follow up on, and when.

**Contents:** [Getting started](#getting-started) · [Following up](#following-up) · [The notify gate](#the-notify-gate) · [Recall by cue](#recall-by-cue) · [Staying right](#staying-right) · [Reading memory](#reading-memory) · [Where it works](#where-it-works) · [License](#license)

## Getting started

One command gives Claude Code, Claude Desktop and Cursor one shared memory. Any other MCP client takes one flag.

```bash
npx xavier init
```

No extra setup needed. Everything stays in one file on your laptop. With yarn, bun or pnpm: `yarn dlx xavier init`, `bunx xavier init`, `pnpm dlx xavier init`.

Remembering needs no key. Checking back and speaking first need a model key: set `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY`.

When building a custom personal agent, install it and add Xavier to the framework you already use:

```bash
npm i xavier
```

Each framework below also needs its own packages: `ai` and a provider such as `@ai-sdk/anthropic` for the AI SDK, `@flue/runtime` and `valibot` for Flue.

> **One shared memory by default.** `openMemory()` opens `~/.xavier/memory.db`, the same file `npx xavier init` gives your AI tools. To keep an agent apart, say work from personal, give it its own: `openMemory({ db: "./work.db" })`.

<details open>
<summary><b>AI SDK</b></summary>

```ts
import { openMemory } from "xavier/local";
import { xavier } from "xavier/ai-sdk";

const memory = await openMemory({
  onNotification: (text) => bot.send(text),
});
const model = xavier(anthropic("claude-sonnet-5-5"), memory);
```

Use `model` as usual. With `onNotification`, each turn is also saved right away (one small model call), so "remind me in five minutes" works. `onNotification` is called when there's something worth saying: send it to Telegram, WhatsApp, wherever you talk. For many users, pass each one's id: `xavier(model, memory, { user: id })`.

</details>

<details>
<summary><b>Vercel Eve</b></summary>

```ts
// agent/memory/xavier.ts
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";
import { xavier } from "xavier/eve";
import { openMemory } from "xavier/local";

export default defineMemory({
  ...xavier(() => openMemory({ capture: "post-turn" })),
  scope: byPrincipal,
});
```

`capture: "post-turn"` saves after each reply, since a serverless function may not live to review the chat later. It needs a model key. On Vercel, set `XAVIER_DB` to a Postgres or Turso URL: files there don't last. To send reminders on time, call `memory.tick()` from a Vercel cron.

</details>

<details>
<summary><b>Mastra</b></summary>

```ts
import { Agent } from "@mastra/core/agent";
import { openMemory } from "xavier/local";
import { xavier } from "xavier/mastra";

const memory = xavier(await openMemory());
const agent = new Agent({
  id, name, instructions, model,
  inputProcessors: [memory],
  outputProcessors: [memory],
});
```

</details>

<details>
<summary><b>Flue</b></summary>

```ts
"use agent";
import { type AgentProps, useModel } from "@flue/runtime";
import { useXavier } from "xavier/flue";
import { openMemory } from "xavier/local";

const memory = await openMemory();

export function Assistant({ id }: AgentProps) {
  useModel("anthropic/claude-sonnet-4-6");
  useXavier(memory, { id });
  return "You are a helpful assistant.";
}
```

Background reviews don't use the agent's `useModel`. Set `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY`, or pass `openMemory({ model })`; without one, chats are never reviewed.

</details>

<details>
<summary><b>Anything else</b></summary>

Every integration does two things on each turn: it puts the instructions in the system prompt, and it gives the model the tools, bound to one user. Without one, call the same functions yourself:

```ts
const { skill, memory: block } = await memory.promptParts({ user: user.id, message: userText });
// system prompt: skill (cache it), then your own prompt, then block

const hidden = await memory.sessions.forgotten(user.id, history.map((m) => m.text));
// replace those messages with "[forgotten]" in the history you resend

const { tools } = memory.forAgent({ agentId: "lead", user: user.id, sessionId });
// each tool: { name, description, parameters (JSON Schema), execute(args) => Promise<string> }

await memory.sessions.log(sessionId, { role: "user", content: userText, user: user.id, key: message.id });
await memory.sessions.log(sessionId, { role: "assistant", content: replyText });
```

`key` is your platform's message id: logging the same key twice saves nothing, so a retried webhook is safe. Without a session id, messages go into the user's current 4-hour window. Call `memory.sessions.end(id)` when a conversation is over, and `memory.review(id)` before compacting an agent's context.

To have your own agent decide what to say, instead of Xavier writing the message, use `attachHost`. It hands your agent a brief when a check is due:

```ts
import { attachHost, createMemory } from "xavier";

const memory = createMemory({ db, attention: "personal" });
await memory.users.set(user.id, { timezone: "Europe/Lisbon" });

const host = await attachHost(memory, async (brief) => {
  // brief.brief is for your agent, not the text to send.
  // Decide, then send on your channel only if it matters.
});

// attachHost starts no timer: run due checks yourself, on each message or from a cron.
const due = await memory.next();
if (due && due.getTime() <= Date.now()) await memory.tick();
// host.stop() on shutdown. A brief still pending waits for the next attach.
```

</details>

## Following up

Something you're waiting on becomes a watch. Checks back off from hourly to daily, and expire after 14 days.

> **You:** Tell me when John replies about the invoice.<br />
> **Agent:** On it. I'll tell you when he does.

```ts
memory.addCheck("gmail.search", async (job) => {
  const { query } = job.hint!;
  const changed = await gmail.hasNew(query, job.watermark);
  return { changed };
});
```

This checks Gmail for new mail matching the watch, with no model call. Your agent is woken only when something changed.

Three episodes at a steady interval become a habit. When one goes quiet past its usual interval, Xavier raises it once.

> **Agent:** You usually buy Rex's food about every four weeks, and it's been six. Want me to remind you?

<details>
<summary><b>Full control: tasks, checks and events</b></summary>

`openMemory({ onNotification })` writes and sends messages for you. With `createMemory`, you wire each part:

```ts
const memory = createMemory({ db, proactive: "implicit", limits: { wakes: 10 }, availability: async (s) => calendar.busy(s) });

memory.onTaskDue(async ({ job, skill, prompt }) => {
  const out = await myAgent.run({ system: skill, input: prompt }); // with its own tools: email, calendar
  return out; // { status: "no_change" | "fired" | "resolved", message?, summary?, watermark?, eventKey?, actions? }
});
memory.onNotification(async (n) => push.send(n.user, n.message, n.actions));
memory.addCheck("gmail.search", async (job) => ({ changed: await gmail.hasNew(job.hint!.query, job.watermark) }));

// from a cron, every few minutes
await memory.tasks.run();
```

| Task | Example |
|---|---|
| `watch` | Something the user is waiting on: "tell me when John replies" |
| `routine` | Runs on a schedule: "every Monday, check flight prices" |
| `reminder` | A user commitment with a time |

Two more start on their own: the agent's own promise with a due date, and a date the user celebrates, which gets a note 3 days ahead.

| `proactive` | Behavior |
|---|---|
| `"explicit-only"` | Only what the user asked for |
| `"implicit"` | Also the watches and follow-ups it infers, and habit breaks |
| `"off"` | Nothing is sent, and the agent gets no tool to create tasks |

`memory.events.log` wakes a matching task right away, instead of waiting for the next check:

```ts
await memory.events.log("ana", { type: "email.received", id: msg.id, data: { from: msg.from, subject: msg.subject } });
```

</details>

Habit breaks need `proactive: "implicit"`. `openMemory` sets it for you, and so does `createMemory` with `attention: "personal"`. Otherwise `createMemory` starts at `explicit-only`, which follows up only on what people ask it to track.

## The notify gate

Every message passes a gate written in code: your rules, your delivery hours, and a cap of three a day.

Delivery hours default to 09:00 to 21:30 in the user's timezone, narrowed to when they are active, so a follow-up at night waits for the morning. Set your own with `notifications: { deliveryHours }`; those are kept as they are.

A reminder goes out at the time you asked for, whatever the hours or the cap. Only a rule like "never wake me up" holds it. That covers "remind me at four" said in chat, as long as the memory keeps your words. Something the agent offered to do itself also goes out at its time, but counts toward the three a day. A reminder with a date and no time comes at 09:00, or when your delivery hours start.

> **Agent:** The Lego store has a sale on this weekend.<br />
> **You:** Not for me.<br />
> **Agent:** Got it. I'll skip those.

```ts
await memory.notifications.feedback(id, "not_for_me");
// or "useful", "snooze", "stop"
```

This records your reaction to a message. Two ignored in a category raise the bar for it.

## Recall by cue

Open items carry cues: people, places, activities. A matching message brings one back, with no model call.

> **You:** Doing laundry now.<br />
> **Agent:** Good timing. The coffee-stained white shirt is still in the bathroom.

At most one aside per five messages, and never at a hard moment.

## Staying right

After each chat, a reviewer adds what was missed and fixes what was wrong. A gardener merges duplicates.

A review runs 30 minutes after the last message, or once 40 are waiting, so a short test won't show one. Run it now with `memory.review(sessionId)`: its `status` and `detail` say what happened. `npx xavier status` shows when the last one ran.

> **You:** We finally moved from Chicago to Austin.
>
> *Two months later*
>
> **You:** I need a dentist.<br />
> **Agent:** Here are three near you in Austin. Want me to ask your old one in Chicago to send your records?

New facts replace old ones, and the old ones keep their history.

Only you delete. Forget removes the fact, its history, and its trace in the messages it came from.

> **You:** Forget what I said about the surgery.<br />
> **Agent:** Done. It's gone.

```ts
await memory.forget(entryId);
```

The only hard delete. Background work can only archive.

## Reading memory

Declare typed values your code can query, like a breed or a budget. Each one points at the fact behind it.

> **You:** Rex is a husky. He just turned three.<br />
> **Agent:** Happy birthday, Rex.

```ts
await memory.signals.get("me");
// { "dog.breed": "husky", "dog.age": 3 }
```

Memory is Markdown, one bullet per fact. Read it, edit it, or keep a folder in sync both ways.

```bash
npx xavier mirror ~/memory
```

Edit a bullet to correct a fact. Delete one to archive it.

## Where it works

Xavier is a library, not a service. It runs inside your agent on Node, Bun or Cloudflare Workers, with any framework above.

Pick your database with one variable. Nothing else in your code changes, and tables create themselves on first use.

| Where | Set | Install |
|---|---|---|
| Local file | nothing: memory lives in `~/.xavier/memory.db` | nothing |
| Postgres 13+ (Neon, Supabase, your own) | `XAVIER_DB=postgres://...` | `pg` |
| Turso | `XAVIER_DB=libsql://...` (or `https://...`) and `XAVIER_DB_TOKEN=...` | `@libsql/client` |

On Cloudflare, use D1:

```ts
import { createMemory } from "xavier";
import { d1 } from "xavier/d1";

const memory = createMemory({
  db: d1(env.DB),
  waitUntil: (work) => ctx.waitUntil(work),
});
```

No Docker, no server, no vector database. Every environment variable is listed in [`.env.example`](.env.example).

`openMemory`'s timer lives as long as the process. On a serverless host, call `memory.tick()` from a cron every minute or so, or reminders wait for the next visit.

<details>
<summary><b>Every adapter, for <code>createMemory</code></b></summary>

`createMemory` takes a driver and fills in nothing for you. Use it on Workers, in a Durable Object, or when you want full control.

| Host | Adapter |
|---|---|
| Node 22.16+ | `nodeSqlite(new DatabaseSync(file))` from `xavier/node-sqlite` |
| Node, native | `betterSqlite(new Database(file))` from `xavier/better-sqlite3` |
| Bun | `bunSqlite(new Database(file))` from `xavier/bun-sqlite` |
| Cloudflare D1 | `d1(env.DB)` from `xavier/d1` |
| Durable Object (one database per user) | `durableObjectSql(ctx.storage)` from `xavier/durable-object` |
| Turso / libSQL | `libsql(createClient({ url, authToken }))` from `xavier/libsql` |
| Postgres | `postgres(new Pool({ connectionString }))` from `xavier/postgres`, with `pg` or `@neondatabase/serverless` |

</details>

<details>
<summary><b>Migrations</b></summary>

Tables are created and upgraded on first use. On Postgres they live in their own schema, `xavier`, apart from yours.

An old version refuses a database a newer one has upgraded. If your deploys overlap, pass `autoMigrate: false` and run `npx xavier migrate` (or `memory.migrate()`) as a deploy step.

If another tool owns your migrations, print one script for an empty database and add it there: `npx xavier migrate --sql postgres`, or `--sql sqlite` for D1 and Turso.

</details>

<details>
<summary><b>CLI commands</b></summary>

| Command | Does |
|---|---|
| `init` | Adds Xavier to the MCP config of Claude Code, Claude Desktop and Cursor |
| `mcp` | Runs an MCP server over stdio |
| `mirror <dir>` | Keeps a folder of Markdown in sync with memory. `--once` runs one pass |
| `serve` | Serves HTTP at `/memory` and MCP at `/mcp` on 127.0.0.1:8787. Needs `XAVIER_TOKEN`, which opens every user's memory at `/memory`; below `--scope write` only `/mcp` is served |
| `status` | Shows counts, and when maintenance is next due |
| `tick` | Runs one maintenance pass, for a cron |
| `export` | Prints memory as Markdown, or writes it with `--out <dir>` |
| `forget <id>` | Deletes one fact for good. `--user <id> --confirm <id>` deletes everything about a person |
| `tasks` | Lists reminders, waits and routines |
| `migrate` | Creates or upgrades the tables. `--sql postgres` or `--sql sqlite` prints the SQL |

Every command takes `--db` and `--user`. `mcp` and `serve` take `--scope read`, `propose` or `write`. `mcp`, `mirror` and `serve` take `--proactive off`, `explicit-only` or `implicit` (default `implicit`, or `XAVIER_PROACTIVE`).

</details>

## Learn more

- [A terminal assistant in 60 lines](examples/terminal-chat.mjs): Xavier with nothing but a model key. Run it with `ANTHROPIC_API_KEY=... node examples/terminal-chat.mjs` after `pnpm build`
- [Design](DESIGN.md): why it works this way
- [Contributing](CONTRIBUTING.md)

## License

Xavier is MIT licensed. Use it, change it, sell it. Do anything you want with it.

[Follow me on X](https://x.com/marcopfortes)

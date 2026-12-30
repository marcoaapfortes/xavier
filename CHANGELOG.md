# xavier

## 0.4.1

### Patch Changes

- be32b9f: `xavier --version` prints the installed version, and `xavier mcp` and `xavier serve` report it to MCP clients instead of `0.0.0`.

## 0.4.0

### Minor Changes

- 0153c7f: Every reminder you ask for in chat arrives on its day. A promise that quotes the user's own message no longer counts toward the daily cap, so the fourth reminder of a day is not held until the next. A reminder set for 00:00 fires at midnight instead of the morning before, one with a date and no time waits for delivery hours, and moving a snoozed reminder clears the snooze. For a date with no time, a task's `dueAt` and `snoozedUntil` are now the midnight that ends that day; use `nextCheckAt` for when it runs. `onTaskDue` and `onNotification` refuse an empty `user`.
- ee4ed64: Reminders arrive when and where they were asked for. A reminder or promise goes out at its own time, outside delivery hours. Reminders are also outside the daily cap; promises count toward it. An MCP server sharing the database leaves it to the app the user asked in for two minutes. `deliveryHours` you set are no longer narrowed, and a promise saved without a time is reported instead of silently never firing.
- bebb494: Queue workers must pass the token from each claim to `memory.tasks.complete(claim.job.id, result, claim.leaseToken)`. Expired claims can no longer finish another worker's job. Notifications respect destination boundaries and critical limits under concurrent delivery. Late embeddings can no longer restore forgotten vectors.

### Patch Changes

- 82b5bef: Agents are told to search memory only when the answer isn't already in the conversation or the memory they were given, and never to announce a search.
- 367da43: Security: one user's agent can no longer reach another user's memory. `mcp`, `mirror` and `serve` run and deliver only their own user's reminders, `claudeMemory` cannot probe, change or delete another user's file shared facts or another agent's notes, and `serve` offers `/memory` only with `--scope write`. `serve` also checks the token before reading a request and refuses bodies over 4 MB, every `POST` under `/memory` needs `content-type: application/json`, and unreviewed suggestions no longer appear in the journal file. A line break hidden in an agent's fact can no longer turn into the user's own rule through `mirror`. `memory_read` escapes stored text, and MCP marks `memory_forget` as destructive. `onTaskDue` and `onNotification` take `{ user }` to serve one user.

## 0.3.0

### Minor Changes

- 516566a: Remove the `shadow` proactive mode. `proactive` now takes `off`, `explicit-only` (the default) or `implicit`, and a config that still says `shadow` fails at startup. The `notify` event loses its `shadow` field. Opening the database runs migration 0021, which marks stored shadow notifications as suppressed: they were never sent.

### Patch Changes

- 3c230bd: Releases carry npm provenance, so npm shows that each version was built from this repository by GitHub Actions.

## 0.2.0

### Minor Changes

- ddab80f: First public release (0.1.0 was never published). Memory for personal AI agents that speaks first: one-line integrations for the AI SDK, Vercel Eve, Mastra, Flue and MCP clients; SQLite, Postgres and Turso; meaning-based search picked from your environment; proactive messages through a notify gate.

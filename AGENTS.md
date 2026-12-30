# Xavier

Read [DESIGN.md](DESIGN.md) (§0 Invariants I1–I22 and the relevant section) before changing storage schema, rules/authority, reviewer or gardener behavior, recall, proactivity, signals, or forgetting.

## Architecture

- `src/core/` holds foundational types, errors, time, runtime options, skills, models, and the `Memory` facade (`index.ts` is the public package barrel).
- `src/storage/` holds `SqlDriver`, SQL/CAS helpers, migrations, subjects, chapters, entries, inferences, forgetting, and dashboard/export queries. All persistence goes through `SqlDriver` with atomic `batch()` and no interactive transactions (I10).
- `src/recall/` holds search/ranking, embeddings, Markdown rendering, prompt instructions, and associative recall (asides).
- `src/agent/` holds rules, sessions, tool bindings, agent scoping, and post-turn capture.
- `src/pipeline/` holds background intelligence: reviewer, gardener, signals, backfill, and shared validation helpers.
- `src/proactive/` holds jobs, the notify gate, wakeups, habit baselines, and breaks.
- `src/adapters/` holds host SQLite adapters. Keep them dependency-free via structural types (ESLint enforces this). SQL is written once, in what SQLite and Postgres both accept; `test/node/postgres.test.ts` catches the rest.
- `src/integrations/` holds framework/protocol/provider adapters (`ai-sdk`, `eve`, `flue`, `mastra`, `mcp`, `http`, `fs-mirror`, `claude-memory`, `memorybench`, `anthropic`, `openai`, `embeddings`, `transformers`, `personal`).
- `src/eval/` holds the eval harness, scripted scenarios, and retrieval ablation.
- `src/cli.ts` and `src/cli/` hold the `xavier` CLI binary and `xavier/local` (`src/cli/local.ts`).
- Web-standard core: `src/` outside `src/cli.ts`, `src/cli/`, and `src/integrations/fs-mirror.ts` uses web-standard APIs only — no `node:*` or `bun:*` imports (ESLint enforces this). Core runtime modules never import CLI or eval code.
- Generated files: never edit `src/storage/migrations.generated.ts` or `src/core/skills.generated.ts` directly. A schema change needs a migration with the same number in `migrations/` (SQLite) and `migrations/postgres/`. Edit those or `skills/*/SKILL.md` and run `pnpm migrations` or `pnpm skills` (`pnpm build` runs both).
- Core invariants live in code, not just prompts: memory is escaped data and only confirmed `instruction` entries bind as rules (I14); tools bind one subject at creation (I15); only `forget` hard-deletes and leaves nothing behind (I3, I13); background runs validate all-or-nothing and stay bounded (I8, I11); every proactive message passes the notify gate in code (I19).

## Validation

Use `pnpm` (`packageManager`) on Node 22 (`.nvmrc`); run `pnpm install` once in a new worktree. Local checks follow the change; CI runs everything on each pull request.

- Before committing: `pnpm lint:files <every touched file>`. Formats with Biome, fixes what ESLint can, and prunes fixed entries from `eslint-suppressions.json`.
- Changed behavior: run the targeted Vitest spec (`pnpm vitest run <file>`); storage, core, or adapter changes also run `pnpm test` (Node + Bun conformance suites).
- Changed types, signatures, or public exports: run `pnpm typecheck` and `pnpm build`.
- Added, moved, or deleted code: run `pnpm dup` and `pnpm knip` (or `pnpm validate` for all checks together).
- Baselines (`eslint-suppressions.json` and `.jscpd-baseline.json`) record pre-existing debt and only shrink. Fix an entry and prune it (`pnpm lint:files`, or `pnpm dup --update-baseline` once `pnpm dup` passes). Never add new suppressions (`--suppress-all`, `--suppress-rule`) or ignore entries.

## Code style

Write code that is direct, minimal, and not over-engineered. Prefer the smallest change that solves the problem, extract helpers only when reused, and avoid speculative abstractions.

The checks enforce:

- Formatting: Biome, 120 columns, spaces, double quotes (`pnpm format`, checked in CI with `pnpm format:check`).
- Comments: names, types, and tests carry internal meaning; lasting design rationale belongs in `DESIGN.md`. Only JSDoc (`/** ... */`) on exported APIs/types and tool directives (`eslint-disable-next-line rule -- reason`, `@ts-expect-error reason`, `/// <reference ... />`) are allowed (`local/no-inline-comments`).
- File length: at most 300 lines per file after formatting (`max-lines`). Split by responsibility before reaching it.
- Strict TypeScript: `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, and `verbatimModuleSyntax` in `tsconfig.json`, plus `typescript-eslint` `strictTypeChecked`, `stylisticTypeChecked`, and exhaustive switches. Both `interface` and `type` are allowed for public API ergonomics.
- DRY and dead code: `pnpm dup` (jscpd, including near-miss clones) fails on any new duplicate; `pnpm knip` fails on unused files, exports, types, or dependencies.

# Contributing

Thanks for helping. This page covers setup, the checks every change passes, and how releases work.

## Setup

You need Node 22 (see `.nvmrc`), pnpm and, for the second test suite, Bun.

```bash filename="Terminal"
git clone https://github.com/marcoaapfortes/xavier.git
cd xavier
pnpm install
pnpm test
```

Copy `.env.example` to `.env` only if you run the evals against a real model. Nothing else needs a key.

## Before you write code

- Read [DESIGN.md](DESIGN.md) §0. Its invariants (I1–I22) are enforced in code, not prompts, and a change that breaks one is not merged.
- For anything larger than a fix, open an issue first so we can agree on the shape.
- Keep changes small. The smallest change that fully solves the problem wins.

## Checks

CI runs all of these on every pull request. Run the ones your change touches first:

| You changed | Run |
|---|---|
| Any file | `pnpm lint:files <files>` (formats and fixes) |
| Behavior | `pnpm vitest run <spec>`, and `pnpm test` for storage, core or adapters |
| Types or exports | `pnpm typecheck` and `pnpm build` |
| Added, moved or deleted code | `pnpm dup` and `pnpm knip` |
| Everything at once | `pnpm validate` |

Rules the checks enforce:

- Files stay at or under 300 lines.
- Comments are JSDoc on exported APIs only. Rationale belongs in `DESIGN.md`.
- No new lint suppressions or duplicate-code baseline entries. Those files only shrink.
- Schema changes add a migration with the same number in `migrations/` and `migrations/postgres/`, then run `pnpm migrations`. Never edit `*.generated.ts`.
- Code outside `src/cli*` uses web-standard APIs only, so it runs on Workers, Bun and Node.

## Pull requests

1. Branch from `main`.
2. Add a changeset if users will notice the change (see below).
3. Fill in the pull request template.
4. A maintainer reviews it. CI must pass before merge.

## Releases

Releases are automatic. Every pull request that changes what users get adds a changeset:

```bash filename="Terminal"
pnpm changeset
```

Pick `patch` for fixes, `minor` for new features, and `major` for breaking changes, then write one sentence for the changelog. Docs, tests and internal refactors need none.

When changesets reach `main`, a **Release** pull request opens with the new version and the changelog. Merging it runs every check again, then publishes to npm with provenance, tags the version and creates the GitHub release.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).

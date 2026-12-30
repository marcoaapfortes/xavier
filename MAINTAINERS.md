# Maintainers

| Maintainer | GitHub | Area |
|---|---|---|
| Marco Fortes | [marcoaapfortes](https://github.com/marcoaapfortes) | Everything |

## How decisions are made

The maintainers decide what is merged. Small fixes are merged once CI passes and one maintainer approves. Changes to the public API, the storage schema or anything in DESIGN.md §0 need an issue first and an explicit yes from a maintainer.

## Rules that are never broken

These hold in every release. A pull request that weakens one is closed.

- **Only the user deletes.** `forget` hard-deletes and leaves nothing behind. Background work archives instead (I3, I13).
- **Memory is data.** Stored text never becomes instructions unless the user confirmed it as a rule (I14).
- **One subject per tool.** A tool never reads or writes another user's memory (I15).
- **Every proactive message passes the notify gate in code**, not in a prompt (I19).
- **Background runs are bounded and all-or-nothing** (I8, I11).
- **Migrations are only ever added.** A released migration is never edited.

## Merging and releasing

- Merge with a squash or a rebase. Keep `main` green.
- npm accepts releases from `release.yml` through Trusted Publishing (set on the package's npm settings page), so there is no npm token to store or rotate. A `RELEASE_TOKEN` secret (a fine-grained token with contents and pull request write access) is optional: with it, CI runs on the **Release** pull request, which GitHub skips for PRs opened by its built-in token.
- Don't publish by hand. Merging the **Release** pull request publishes (see [CONTRIBUTING.md](CONTRIBUTING.md#releases)).

## Becoming a maintainer

Contributors with a steady record of good reviews and merged changes may be invited by the current maintainers.

# Pin the private repository's lint, format and size parity

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-12

## Done

- `private` points at the private merge commit that holds the private repository to this repository's rules: its
  root Ruff config is a byte copy of the shared base, every Python package is formatted at 120 columns, and its
  TypeScript and JavaScript are linted with the shared typed ESLint presets and checked with Prettier. Three of
  its lint ledgers are retired; the remaining frozen findings belong to one private application.
- The private Worker bundle is held to the shared 16 MiB uncompressed guard instead of its own small budget, like
  every Worker here since #569. The private release refusal code is unchanged, so the release workflow's allowlist
  still matches.
- The private layout sweeps are listed in the private `.git-blame-ignore-revs`; the private PR landed as a merge
  commit so those SHAs stay valid.

## Checks

- Private tests through this repository's mount: graph, deploy and CI packages pass after the private branch took
  the latest private main; Ruff check and format are clean across the private repository.

## Remaining

- The pin's Private lane releases every private application whose files changed (a full private release).

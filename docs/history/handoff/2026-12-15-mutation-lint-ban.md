# The web lint preset refuses TanStack's own useMutation

Branch: claude/project-thread-9jpxbr
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `tools/config/eslint.mjs`: the `web` preset adds `no-restricted-imports` for `useMutation` from
  `@tanstack/react-query`, pointing at `@ziyixi/query-kit`. `packages/query-kit/src/mutation.ts` imports TanStack's
  hook under a disable comment, the one exception; the preset's unused-directive check fails it if the rule ever goes.
  This replaces the private UI's own page-scan test.
- `private` gitlink moves to the private main merge of that UI's switch to the package (the commit after the previous
  pin; nothing else).
- `packages/query-kit/README.md` describes the ban.

## Remaining

- None.

## Merge order

The package (#773) and the private switch are on their mains; this pull request pins the private merge commit.

## Evidence

- Locally, every `web`-preset lint passes with the ban (19 public packages and apps, and the two private web UIs at
  the pinned tree); with one Model Router import switched back to TanStack's hook its lint fails with
  `'useMutation' import from '@tanstack/react-query' is restricted`.

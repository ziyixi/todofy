# Home lists the flow stages' codes for the ops policy's inventory check

Branch: claude/project-thread-aztj91
Status: in-progress
Updated: 2026-12-14

## Done

- `dashboard/worker/src/item-codes.ts` also exports `STAGE_CODES`: each flow stage's signals (registry.ts `FLOWS`)
  under the stage's entry, and the platform's (`PLATFORM_SIGNALS`) under `*`. `stage-codes.json` is its golden copy
  (`//dashboard/worker/test:item-codes_test`, `UPDATE_GOLDEN=1` rewrites both copies).
- The private pin carries the inventory check reading it and the private applications' own codes, with their rules
  (tracked in the private repository's handoff).

## Remaining

- Branch `CI gate` green on the merged private commit, then squash-merge.

## Merge order

1. Private PR merged to private `main` first; re-pin the gitlink to its merge commit.
2. Branch `CI gate` green, then squash-merge here.

## Evidence

- Local vitest `item-codes` (4 tests) and Bazel `//dashboard/worker/test:item-codes_test` pass; `tsc --noEmit` and
  ESLint clean on the changed files.

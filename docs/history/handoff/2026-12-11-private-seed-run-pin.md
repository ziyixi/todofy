# Pin the private application's one-run seeding and name its new release step

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `private` points at the private merge commit: a private batch application reads every report of its seed list in one
  run, runs hold a lock on its store, and each release starts one long run last without waiting for it.
- `tools/bazel/ci/private_diagnostics.py`: the step `structure` (that release step) and the job code `store_busy` (a
  run that found the store held by another) may leave the private boundary; tests in `test_private_diagnostics.py`.

## Remaining

- None in this branch. Reading the private application's first one-run seeding is a private follow-up.

## Merge order

The private PR first, then this one.

## Evidence

- `test_private_diagnostics`: 12 tests OK. Private plain runs: 251 engine and 37 deploy tests OK.
- First CI run of this branch: Private Bazel built the pinned private sources and passed 22 of 22 test targets; it
  failed only because that commit was not yet on the private main.

## After release

- Dispatch the private operation's release; its diagnostics show the step `structure` after `replica`.

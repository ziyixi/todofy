# Pin the private as-of year and seed identifier fix

Branch: claude/project-thread-75jgcr
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- `private` points at the private merge commit that fixes how an unreleased derivation step reads the year of an
  open-ended statement, and corrects one identifier in a hand-picked seed list.

## Remaining

- None.

## Merge order

1. Private PR, then this pin.

## Evidence

- Private unit tests for the changed modules pass locally; every private Bazel shard passed on the branch head before the private merge.

## After release

- Dispatch the private application's release on `main` once the whole `CI and deploy` run for the pin is green.

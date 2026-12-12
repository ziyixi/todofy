# Pin the private as-of year and seed identifier fix

Branch: claude/project-thread-75jgcr
Status: in-progress
Updated: 2026-12-12

## Done

- `private` points at the private branch head that fixes how an unreleased derivation step reads the year of an
  open-ended statement, and corrects one identifier in a hand-picked seed list.

## Remaining

- After the private shards pass: merge the private PR, move the gitlink to its merge commit, archive this file.

## Merge order

1. Private PR, then this pin.

## Evidence

- Private unit tests for the changed modules pass locally; the private shards run on this branch.

## After release

- Dispatch the private application's release on `main` once the whole `CI and deploy` run for the pin is green.

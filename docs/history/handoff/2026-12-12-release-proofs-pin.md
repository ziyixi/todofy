# Pin a private application whose release checks its machine proofs at once

Branch: claude/release-proofs-pin-1797096736
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- The private gitlink moves to the private commit where the private application's release run checks its machine
  proofs too, within a short budget that keeps the release inside its time limit, so a release shows where the
  proofs stand at once instead of after the next scheduled run.
- The private commit is on the private main (squash merge) before this PR merges.

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- The private application's engine tests and its deploy targets pass locally.

## After release

- The release's own page run records the first proof and conflict results.

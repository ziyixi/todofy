# Pin a private application whose release runs report the stored proof checks

Branch: claude/proof-state-pin-1797009971
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit where a release's own page run, which skips the machine
  proof checks, reports the counts the last scheduled run stored instead of nothing, so a release no longer hides
  where those checks stand.
- The pin also carries the earlier private commit that keeps only the affected part of an earlier reading when a
  second reading fails on part of a document.
- The private commits are on the private main (squash merges) before this PR merges.

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- The private application's engine tests and ruff pass locally.

## After release

- The release's status record shows the stored proof and conflict counts.

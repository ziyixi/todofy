# Pin a private application whose review rejections hold for later readings

Branch: claude/sticky-reviews-pin-1796997391
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit where a daily review's rejection of a link also rejects later
  readings of the same claim from the same document (its extractor now reads every document again), unless some
  reading of that claim was judged supported.
- The private commit is on the private main (squash merge) before this PR merges.

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- The private application's engine tests and ruff pass locally.

## After release

- Its next twice-daily job rejects re-read links the review already rejected.

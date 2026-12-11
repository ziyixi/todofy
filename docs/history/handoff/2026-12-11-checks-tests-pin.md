# Pin a private application whose engine tests hold once a learned check exists

Branch: claude/checks-tests-pin-1797012527
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit where two engine tests no longer assume that the private
  application has no learned checks, so its daily review can land its first check.
- The pin also carries the earlier private commit that keeps the daily review's verdicts as test cases (the same
  commit another open pin PR carries).
- The private commits are on the private main (squash merges) before this PR merges.

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- The private application's whole engine suite passes locally with and without a simulated learned check.

## After release

- Nothing changes at run time; the next daily review may add a check.

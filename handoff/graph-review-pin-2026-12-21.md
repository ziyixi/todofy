# Pin a private application's review cases and checks for 2026-12-18 to 2026-12-21

Branch: claude/review-pin-2026-12-21
Status: in-progress
Updated: 2026-12-21

## Done

- Points the private gitlink at the private commit that keeps four days of review verdicts (362) as test cases for a
  private batch application's checks, narrows four checks that held links the review judged correct, and adds one check
  (an owner stored as the affiliate of what it owns).

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- The private replay of the checks against the case set passes locally, with the evaluator parity test; the pin run's
  private target plan and test shards decide the merge.

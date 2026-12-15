# Pin a private application's fifth daily review cases and checks

Branch: claude/review-pin-2026-12-15
Status: in-progress
Updated: 2026-12-15

## Done

- The private gitlink points at the private review branch that keeps the fifth daily review's 100 verdicts as test
  cases for a private batch application's checks, narrows one check that held a link the review judged correct, and
  adds one check (a link stored as "terms withheld" whose quote says nothing is withheld).

## Remaining

- Point the gitlink at the private squash merge commit once the private PR merges.

## Merge order

After the private PR.

## Evidence

- The private replay of the checks against the case set passes locally, with the evaluator parity test.

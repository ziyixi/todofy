# Pin a private application's second daily review cases

Branch: claude/review-pin-2026-12-12
Status: in-progress
Updated: 2026-12-12

## Done

- The private gitlink moves to the private commit that keeps the second daily review's 80 verdicts as test cases for
  a private batch application's checks. No check is added. The pin also carries the two newer commits already on the
  private main, which other branches merged there.

## Remaining

- After the private PR merges, point the gitlink at its squash merge commit.

## Merge order

After the private PR.

## Evidence

- The private replay of the checks against the case set passes.

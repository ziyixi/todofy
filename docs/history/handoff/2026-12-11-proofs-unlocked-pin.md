# Pin a private application's shadow check that no longer holds its store

Branch: claude/proofs-unlocked-pin-1796981577
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit whose twice-daily job runs its shadow Lean check after it has
  released its store, writing the results under the store's lock again, and skips that check in the run a release
  starts and waits for. Releases no longer wait for the check, and a release started during a scheduled run no
  longer waits for its lock.
- The private commit is on the private main (squash merge) before this PR merges.

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- The private application's engine and deploy tests, ruff check and format pass locally against the parent's Lean
  toolchain.

## After release

- The private application's release run reports no shadow-check counts; its next scheduled run does.

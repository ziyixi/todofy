# Pin a private application's freezes on the public SEC clock

Branch: claude/project-thread-6nqoll
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit whose default research recipe sets `sec_clock: public` (SDK
  2.10.0, #477), so new freezes read SEC filing families on the public instant of contract research-clock-v1, and
  whose research model package pins SDK 2.10.0 at 6819b59. The weekly production template keeps its own older SDK,
  which ignores the key, until its next cut (a private follow-up records it).
- The range also carries two other threads' private commits: one records rebuild steps kept outside the code, one
  adds a Lean contract test for the weekly attempt ledger (tests only).
- The private commit is on the private main (squash merge) before this PR merges.

## Remaining

- None in this repository.

## Merge order

After the private PR.

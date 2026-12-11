# Pin a private application's public research clock

Branch: claude/project-thread-6nqoll
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private commit whose model package reads a filing's public instant (contract
  research-clock-v1: max(acceptance, 06:00 New York on the filing date)) for its graph features and its leakage
  truncation, and whose collector, model and web calendar tests run every case of
  `//contracts/research-clock-v1:cases`; its web calendar gains NYSE's unscheduled closures, and its model package
  runs `clock_reads_test`.
- The pinned private commit also carries the web calendar contract test's type fix (its loop bounds failed the
  web project's `tsc` with `noUncheckedIndexedAccess`) and the private main commit before it (the release scope's
  grant of the observer's CronJob list, whose own pin PR is open).
- The private commit is on the private main (squash merge) before this PR merges.

## Remaining

- New research datasets SDK options that time filings by the public instant in the frozen feature groups that still
  compare raw acceptance (listed in `packages/research-datasets/clock_reads.json`).

## Merge order

After the public contract PR (#468, merged) and the private PR.

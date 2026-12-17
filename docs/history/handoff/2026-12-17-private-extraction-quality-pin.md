# Pin a private application's extraction quality fixes

Branch: claude/project-thread-9x0i05
Status: merged
Updated: 2026-12-17
Archived: 2026-12-17

## Done

- Points the private gitlink at the private branch that keeps three kinds of wrong links out of a private batch
  application's graph: a company's place in a stock market index read as membership, links from spoof or fiction
  pages, and summaries copied from one document's claim. The private application's own handoff file has the details.

## Remaining

- None here. The private application's own follow-up file lists the checks after its release.

## Merge order

The private PR merges first, after this PR's checks other than the pin task pass; then this PR, re-pinned.

## Evidence

- The private engine suite, the private Go derivation and checks tests, and its lint pass locally; every private test
  shard of this PR's CI passed before the private PR merged; the gitlink now points at the private merge commit.

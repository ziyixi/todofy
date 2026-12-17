# Pin a private application's extraction quality fixes

Branch: claude/project-thread-9x0i05
Status: in-progress
Updated: 2026-12-17

## Done

- Points the private gitlink at the private branch that keeps three kinds of wrong links out of a private batch
  application's graph: a company's place in a stock market index read as membership, links from spoof or fiction
  pages, and summaries copied from one document's claim. The private application's own handoff file has the details.

## Remaining

- Re-pin to the private squash merge commit once the private PR merges, archive this file, and merge.

## Merge order

The private PR merges first, after this PR's checks other than the pin task pass; then this PR, re-pinned.

## Evidence

- The private engine suite, the private Go derivation and checks tests, and its lint pass locally.

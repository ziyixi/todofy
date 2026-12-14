# Pin a private application's daily held check and full duplicate scan

Branch: claude/project-thread-3qzqb2
Status: in-progress
Updated: 2026-12-14

## Done

- The private gitlink moves to the private change that runs the private application's weekly job every morning
  (the full run on Sundays; on other mornings, while its promotion breaker is on, a check of the held items by
  extractor version that clears the breaker once the current version passes), compares every not yet compared item
  for duplicates in one run, and reports each recorded job's peak memory (details in the private repository's
  handoff file).

## Remaining

- Merge after the private PR, then repoint the gitlink to the private squash merge commit.

## Merge order

After the private PR.

## Evidence

- Pending the first pin run.

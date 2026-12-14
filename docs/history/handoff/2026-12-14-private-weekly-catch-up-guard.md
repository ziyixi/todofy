# Pin a private application's weekly catch-up guard

Branch: claude/project-thread-3qzqb2
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- The private gitlink moves to the private squash merge commit of the change that keeps a release from starting the weekly run again while the
  private application's long structure run holds its store, and lets a try that found the store busy be retried
  (details in the private repository's handoff file).

## Remaining

- None in this repository; the next release with no structure run in flight starts the weekly run again.

## Merge order

After the private PR.

## Evidence

- The first pin run (gitlink at the private branch head): private plan green with 8 private test targets passed;
  only the two checks that need the private commit on the private main failed.

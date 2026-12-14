# Pin a private application's weekly catch-up guard

Branch: claude/project-thread-3qzqb2
Status: in-progress
Updated: 2026-12-14

## Done

- The private gitlink moves to the private change that keeps a release from starting the weekly run again while the
  private application's long structure run holds its store, and lets a try that found the store busy be retried
  (details in the private repository's handoff file).

## Remaining

- Re-point the gitlink to the private squash merge commit, then archive this file and merge.

## Merge order

After the private PR.

## Evidence

- Private local tests for the change pass; this PR's CI runs the private Bazel checks.

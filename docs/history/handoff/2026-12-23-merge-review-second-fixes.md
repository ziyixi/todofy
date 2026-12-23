# Second fixes from the review of two days of merges

Branch: claude/project-thread-nu5spo
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The rest of the fixes from reading everything merged between 2026-12-21 22:00Z and 2026-12-22 22:00Z again as one whole
(the first ones: [2026-12-22-merge-review-first-fixes](2026-12-22-merge-review-first-fixes.md)). Each one has a test that
failed before.

## Done

- Home: a store over its declared size and a full account allowance are two items with codes of their own, so closing one
  no longer hides the other; its pages say what to do about each.
- The private pointer moves to the private half, which has its own file there.

## Remaining

- Confirmed faults that nobody has begun are kept in one list outside the repository, named in the project's hand-over.

## Evidence

- `bazel test //dashboard/worker/...` and the private targets of the changed parts: only the image tests, which need
  Docker, wait for CI.

## After release

- Home: an open item about a store closes once under its old code and opens again under the new one.

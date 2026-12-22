# Pin a private batch application's corrections

Branch: claude/project-thread-yn09sb
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `private` moves to a private commit that adds corrections to one private batch application's stored data, the code
  that applies them and their cases. What it does, its checks and what to look at after the release are in the private
  repository's own handoff archive.
- No public code changes.

## Checks

- The private checks this pin selects run on this branch. The private pull request merges only through
  `tools/bazel/ci/merge_ready.py --private-pr`, before this one.

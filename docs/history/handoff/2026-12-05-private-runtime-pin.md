# Pin the private app's measured runtime versions

Branch: claude/project-thread-ddvw2i
Status: merged
Archived: 2026-12-05

## Done

- The `private` gitlink moves to private `main`'s merge of the change that pins the private app's notebook runtime to
  the versions a live probe measured, and adds a new notebook template carrying them beside the existing one, whose
  bytes are unchanged. Its own handoff and follow-up live in the private repository.
- The owner asked on 2026-12-04 for this to land at once. The branch `CI gate` (Private Bazel on the pinned revision)
  passed before merge, and the live job list was checked first.

## Remaining

None in this repository. The private follow-up is tracked in the private repository's handoff.

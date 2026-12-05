# Pin the private research-run infrastructure

Branch: claude/project-thread-ddvw2i
Status: merged
Archived: 2026-12-05

## Done

- The `private` gitlink moves to private `main`'s merge of the change that builds on research datasets SDK 2.9.0:
  research runs started from the console, notebook upload, new template versions beside the pinned ones, the
  benchmark anchor, delisting settlement and a statistics library. The private app's notebooks and runtime now pin
  the 2.9.0 merge. Its own handoff and follow-up live in the private repository.
- The owner asked on 2026-12-04 for this to land at once. The branch `CI gate` (Private Bazel on the pinned revision)
  passed before merge, and the live job list was checked first.

## Remaining

None in this repository. The private follow-up is tracked in the private repository's handoff.

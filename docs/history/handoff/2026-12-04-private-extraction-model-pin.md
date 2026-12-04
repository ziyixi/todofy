# Pin the private extraction model switch

Branch: claude/project-thread-fnpplh
Status: merged
Archived: 2026-12-04

## Done

- The `private` gitlink moves to private `main`'s merge of the change that runs the private app's new extraction
  campaigns on a Claude model through the Router (the OpenAI API route now returns `MODEL_SPEND_LIMIT`). The private
  commit is on private `main`; its own handoff and follow-up live in the private repository.
- Merged in the private-release slot the coordinator gave on 2026-12-04, after the previous private pin had landed and
  reconciled. The branch `CI gate` (Private Bazel on the pinned revision) passed before merge.

## Remaining

None in this repository. The private follow-up is tracked in the private repository's handoff.

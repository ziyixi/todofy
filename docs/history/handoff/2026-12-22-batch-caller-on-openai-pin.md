# Pin the batch caller's default model on OpenAI

Branch: claude/project-thread-cwpik0
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Only the `private` pointer moves. A private application's batches go to OpenAI by default, the last step of
[the owner's choice of provider](2026-12-22-openai-budget-and-exams.md): the Router's OpenAI key has had the right to
files and batches since 22:13Z, and the first batch with it was accepted at 22:16Z. The budget needs no change. The
commit also repairs two of the private exams, and carries one small fix of the same application by another thread. Details,
tests and the way back are in the private repository's handoff.

## Merge order

The private pull request and this one together, with `tools/bazel/ci/merge_ready.py --private-pr … --pin-pr … --merge`.

## Checks after the release

- The Model Router's request list shows the batch caller's batches on an OpenAI model with the state `succeeded`.

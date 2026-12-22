# Pin the batch caller's default model on OpenAI

Branch: claude/project-thread-cwpik0
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The `private` pointer moves: a private application's model calls go to OpenAI by default, the last step of
[the owner's choice of provider](2026-12-22-openai-budget-and-exams.md). The Router's OpenAI key has had the right to
files and batches since 22:13Z, and the first batch with it was accepted at 22:16Z. OpenAI promises a batch only within a
day, and that one had not ended after nineteen minutes, so what this caller's jobs wait for goes out as direct calls;
what a later run collects stays in batches.

`model-router/settings/budget.json` therefore gives the caller `private-jobs` eight ordinary calls at once instead of two,
at most 0.12 USD each instead of 0.50, so its bound (`cap + inflight × per_call`) is a little lower than before. The caps
stay. Details, exams, tests and the way back are in the private repository's handoff.

## Merge order

The private pull request and this one together, with `tools/bazel/ci/merge_ready.py --private-pr … --pin-pr … --merge`.

## Checks after the release

- The Model Router's request list shows the caller's direct calls and, within a day, its batches on an OpenAI model with
  the state `succeeded`.

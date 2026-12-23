# Pin the batch caller's default model on OpenAI, and list fewer things in the morning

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

The same pointer brings a second private change, a correction of a weekly check by how often its model errs.

The prompt of Todofy's morning list (`todofy/worker/ai/daily-picks.prompt`) changes too. GPT-6.2 Sol, which writes the list
since that evening, listed things that do not belong there (public lectures, a deposit's receipt), named one event twice
and left out statements with a due date. The prompt now says so in its rules, for every model: the exam's held-back days
go from 85.3% to 94.8%.

## Merge order

The private pull request and this one together, with `tools/bazel/ci/merge_ready.py --private-pr … --pin-pr … --merge`.

## Checks after the release

- The Model Router's request list shows the caller's direct calls and, within a day, its batches on an OpenAI model with
  the state `succeeded`.

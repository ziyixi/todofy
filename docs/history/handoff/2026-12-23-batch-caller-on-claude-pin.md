# Pin the batch caller's default model on Claude again

Branch: claude/project-thread-cwpik0
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The `private` pointer moves: a private application's model calls go to the Claude API by default again. The owner went
back to it on 2026-12-23 at 04:41Z, which replaces the choice of
[2026-12-22](2026-12-22-batch-caller-on-openai-pin.md). Mailsort and Todofy went back on their settings pages at 04:43Z:
`claude-haiku-5-5` for the queues and the mail summaries, `claude-sonnet-5-5` for the daily report.

Nothing else changes. `model-router/settings/budget.json` holds either provider, the OpenAI code and models stay, batches
already sent to OpenAI are still collected, and the Newsletter stays on the Codex subscription. Todofy's morning list
keeps the rules written the day before, which its exam has not measured on Sonnet; the prompt before them reached 100%
there and is in the parent of d1569987a.

## Merge order

The private pull request and this one together, with `tools/bazel/ci/merge_ready.py --private-pr … --pin-pr … --merge`.

## Checks after the release

- The Model Router's request list shows the caller's next batches on `claude-haiku-5-5`.

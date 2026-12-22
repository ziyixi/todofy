# One declaration for each AI feature

Branch: claude/project-thread-smqolc
Status: in-progress
Updated: 2026-12-22
Area: mailsort, packages, tools

## Done

- `tools/ai` compiles a Dotprompt file and `packages/ai-kit` asks the Model Router with it ([README](../packages/ai-kit/README.md)).
- Sample: Mailsort's classification. Its prompt texts moved unchanged to `mailsort/worker/ai/`.

## Remaining

- The owner reads the one-page design before this merges or any other app moves.
- Mailsort's first exam: add `mailsort/worker/ai/classify.scorecards.json` and drop `unexamined` in the BUILD file.

## Merge order

- Nothing waits on this branch. It changes no proto, no Router code and no stored data.

## Evidence

- The old and the new code sent byte-identical requests for 288 synthetic batches (providers, saved texts, models,
  batch sizes, spam). 358 synthetic answers and failures were handled alike.
- One label differs: an outage reason that arrives with a contradicting code is now shown as unavailable, not as a bad
  request. Both versions wait and charge no mail.
  When that code was 9, saving the settings used to end the wait at once; now the ordinary backoff ends it.
- `//mailsort:check`, `//packages/ai-kit:check`, `//tools/ai:check` and `//.github/scripts/...` pass locally.

## After release

- Watch one ordinary Mailsort pass complete with the saved model and the saved prompt.

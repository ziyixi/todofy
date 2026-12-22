# One declaration for each AI feature

Branch: claude/project-thread-smqolc
Status: in-progress
Updated: 2026-12-22
Area: mailsort, packages, tools

## Done

- `tools/ai` compiles a Dotprompt file and `packages/ai-kit` asks the Model Router with it ([README](../packages/ai-kit/README.md)).
- Sample: Mailsort's classification. Its prompt texts moved unchanged to `mailsort/worker/ai/`.

## Remaining

- The owner has approved the format, and the roll-out to every app after Mailsort. An app has moved only when its own
  calling code is deleted. The Router's provider routes stay.
- The service framework is getting plugins (its own branch). `:<feature>_needs` is this side of the agreed interface.
  When its rule lands: `tools/ai/testing` with the fault scripts, and Mailsort's Router dependency in `app.toml`.
- Mailsort's scorecard, from the exam runner's branch: `mailsort/worker/ai/classify.scorecards.json`. The declared
  default is only the fallback for old settings and stays `unexamined` until somebody examines it.

## Merge order

- After the console redesign (#961): both change `pnpm-lock.yaml`. Regenerate it with
  `pnpm install --lockfile-only --ignore-scripts`.
- It changes no proto, no Router code and no stored data.

## Evidence

- The old and the new code sent byte-identical requests for all 636 exam questions with the live model settings, and
  for 288 synthetic batches (providers, saved texts, models,
  batch sizes, spam). 358 synthetic answers and failures were handled alike.
- One label differs: an outage reason that arrives with a contradicting code is now shown as unavailable, not as a bad
  request. Both versions wait and charge no mail.
  When that code was 9, saving the settings used to end the wait at once; now the ordinary backoff ends it.
- `//mailsort:check`, `//packages/ai-kit:check`, `//tools/ai:check` and `//.github/scripts/...` pass locally.

## After release

- Watch one ordinary Mailsort pass complete with the saved model and the saved prompt.

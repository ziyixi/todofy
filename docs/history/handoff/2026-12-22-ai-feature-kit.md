# One declaration for each AI feature, and Mailsort as its first user

Branch: claude/project-thread-smqolc
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `tools/ai` compiles a Dotprompt file, `packages/ai-kit` asks the Model Router with it
  ([README](../../../packages/ai-kit/README.md)), and `ai_feature` makes each one a use of the service framework's plugin
  `ai`. `tools/ai/testing` has the Router's failures and the seven fault tests every AI feature needs.
- Mailsort's classification is the first. Its prompt texts moved unchanged to `mailsort/worker/ai/`; its own calling
  code is deleted. Its build files are the framework's macros, and `mailsort/faults/` tests the release bundle while the
  Router or Gmail fails. The `wrangler dev` smoke run is gone: its scenarios were in the workerd tests already, but for
  the refused grant and the monthly cap, which are fault tests now.
- An exam asks a declared feature with its own declaration (`Declared` in `tools/evals/adapter.py`).
- Dotprompt brings `yaml`, which Vite would take as its optional peer, and with it every app's packages and release would
  change. `pnpm-workspace.yaml` leaves it out, so only Mailsort is rebuilt and released.
- The private pointer moves to the change that gives a private application's model batches their names before they go
  out, the other half of [named batches](2026-12-22-batch-submission-id.md).
- The fault tests found one fault: a Router that never answers held a sorting pass for ever. No call waits longer now than
  the model's own limit and ten seconds, and it counts as an outage, which charges no mail.

## Evidence

- The old and the new code sent byte-identical requests for all 636 exam questions with the live model settings, and for
  288 synthetic batches (providers, saved texts, models, batch sizes, spam). 358 synthetic answers and failures were
  handled alike.
- One label differs: an outage reason that arrives with a contradicting code is now shown as unavailable, not as a bad
  request. Both versions wait and charge no mail. When that code was 9, saving the settings used to end the wait at once;
  now the ordinary backoff ends it.

## Next

- The other apps follow, one pull request each. An app has moved only when its own calling code is deleted. The Router's
  provider routes stay.
- The declared default model is only the fallback for old settings and stays `unexamined` until somebody examines it.
- After the release: one ordinary sorting pass completes with the saved model and the saved prompt.

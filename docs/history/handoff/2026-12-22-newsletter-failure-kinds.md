# Each call says what it is for, and Newsletter reads model failures from the shared table

Branch: claude/project-thread-smqolc
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The table from a Model Router failure to its meaning (whose fault, which word) is one file for Python,
  `packages/model-router-client/python/src/model_router_client/failures.py`; `ModelRouterError.meaning` gives it.
  `packages/ai-kit` has the same table for TypeScript, and `packages/ai-kit/testdata/failures.json` holds the two together.
- The editor's own two maps are deleted; one map from the shared word to the category of a run's error is left.
- The client keeps the reason the Router sends in an error's details, which it used to drop.
- Every declared AI feature sends its name with each request, and the Newsletter its editorial job (`newsletter.writer`),
  so the model page shows calls, failures and cost by it. The Router had to be released first: it refuses a field it does
  not know.
- The daily picks' prompt (`todofy/worker/ai/daily-picks.prompt`) says that a daily brief or a news digest only relays
  earlier mail, so nothing is picked from it.
- The exams of Mailsort and Todofy build their requests from the `.prompt` files (`Declared` in `tools/evals`), which
  the private pointer brings; a private application names its calls too. `app_code.mjs` no longer garbles a character
  that falls on the edge of a chunk of its input.

## Evidence

- Newsletter's own checks, the client's and the kit's pass. No request changes: prompts, models, retries and the
  conversation loop are as before.
- The daily picks were sat before and after on the 18 days held back for judging, with Sonnet 5.6: everything that had
  to be listed was, both times, and of what was listed 44% was right before and all of it after. On the 14 days used for
  changing the prompt it went from 72% to 95%.
- The three exams' 254 requests say the same as those of the old adapters.
- Four categories of a failed run change their name, all of them labels for the owner: a missing permission is now
  `configuration` (was `authentication`), an unexplained failure of the model is `unavailable` (was `invalid_output`), a
  refusal is `invalid_output` (was `unavailable`), and the caller's own spend limit is `configuration` (was `rate_limit`).

## Next

- After the release: the next daily run finishes, and a failed run on the console shows one of the known categories. The
  next morning's picks hold nothing that only a daily brief mentions.

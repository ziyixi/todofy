# The budget takes OpenAI's callers, and an exam signs in as the Router expects

Branch: claude/project-thread-cwpik0
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

On 2026-12-22 at 22:11Z the owner settled on OpenAI for the API callers and asked for the exams of the new models. The
Newsletter stays on the Codex subscription. No provider code is removed.

- `model-router/settings/budget.json`: from January OpenAI stops at 95 dollars instead of 15. The Claude stop stays 100,
  since the batch caller stays on Claude until a batch passes on OpenAI, and another change of provider then needs no
  new budget. The month's total stays 100: the callers' caps, and not the provider stops, hold it.
- `console` may spend 4 dollars instead of 2 in December only. The bookshelf's first tests had used up the 2, and the
  exams of the new models cost about 1. December's bounds add up to 113 of 120.
- `tools/evals/run.py --by api` never worked: Access lets everyone through to the generate path, so
  `cloudflared access curl` asked for a login the Router does not take. The runner now sends the login of the Router's
  own application in the cookie the Router reads.
- Mailsort and Todofy went to their OpenAI models on their own settings pages at 22:12Z.

After the merge: the Settings workflow pushes the budget, and the exams of mail sorting, mail summaries, the daily picks
and the batch caller are sat on the new models. Then the batch caller moves, once the owner has given the Router's
OpenAI key the right to files and batches.

# Count December's caller caps from when they took effect

Branch: claude/project-thread-epkv3h
Status: merged
Archived: 2026-12-11

The per-caller caps of `model-budget-v1` (`2026-12-11-model-budget-contract.md`) were released at 13:21Z on
2026-12-11 and counted each caller's whole UTC month. Todofy's December estimate before the caps was already $4.005
($2.39 of it on OpenAI before the move to Claude) against its $4 cap, so from its 13:30Z report onwards the Router
answered `CALLER_SPEND_LIMIT`. Todofy recorded `llm_quota`: the day's recommendation was never computed, the
Newsletter run at 06:28 PT got `todofy_unavailable` and sent the edition without its Todofy section, and new mails
waited without summaries. Newsletter ($28 before the caps, about $1.35 a day on Batch) would have reached its $45 cap
around 2026-12-23; Mailsort ($2.04 against $3) was close as well.

## Done on this branch

- `budget.json` callers may name `counted_from` (an RFC 3339 UTC instant). `budget.ts` `capWindowStart` starts a
  caller's cap window there when it falls inside the month of `now`, else at the month's start; `store.ts`
  `monthlyCallerTotal` and `monthlyCallerCost` read from it. Newsletter, Todofy and Mailsort name 13:21Z on
  2026-12-11; the private callers and the console keep the whole month (their caps are monthly figures the owner set
  for them). From January every caller's whole month counts again, so `counted_from` may be dropped then.
- `budget_facts.py` accepts the key and checks its format; it adds no Lean fact. The month bound the gate proves now
  holds for the spend counted from that instant. December's account total is still held by the provider stops
  (Anthropic $95 on the Router's estimate; `private-jobs` yields at the account's $75).
- Contract README and the Router design doc describe the key.

Tests: `model-router/worker/test/budget.test.ts` (each declared `counted_from` starts that month's window and the
next month counts whole; callers without one and unknown callers count the whole month).

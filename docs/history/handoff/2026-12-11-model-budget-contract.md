# Hold the Model Router to the model budget contract

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `model-router/worker/src/budget.json` is the one declaration of the owner's monthly model budget: total $100;
  provider stops Anthropic $95, OpenAI $10, Gemini $5 (Router estimates); per caller a cap, an in-flight limit and a
  per-call bound: Newsletter 45 / 24 / 0.25, private jobs 30 / 2 / 0.5 (yields at the account's Anthropic $75),
  private 8-K 4 / 2 / 1, Todofy 4 / 4 / 0.1, Mailsort 3 / 4 / 0.05, console 2 / 2 / 0.5. The bounds add up to 98.6.
- The Router admits through `budget.ts` `admit`: every caller stops at its cap on its month estimate summed over the
  three providers (`CALLER_SPEND_LIMIT`), an ordinary call waits while the caller has its in-flight limit running
  (`CALLER_INFLIGHT_LIMIT`, `RESOURCE_EXHAUSTED`, retry-after 30 s), and a private batch must fit its whole
  reservation under the cap. Admission is serialized per caller. Gemini is a limited provider (migration 0008 adds its
  partial index). `OPENAI_MONTHLY_LIMIT_USD` and `ANTHROPIC_MONTHLY_LIMIT_USD` left wrangler.toml and are retired in
  `tools/cloud-release/control.py`.
- `contracts/model-budget-v1/ModelBudget.lean` adds reserved calls (`ReserveOk`; the month bound needs a settle at or
  below its reservation); 146 cases and 7 planted mutants. `model-router/worker/test/budget.test.ts` runs every case
  through `admit` and checks budget.json names exactly the Router's callers. `//model-router:budget_gate_test` proves
  with Lean (`decide`) that the bounds fit the total and the yield sits below the Anthropic stop.
- Mailsort maps the two new reasons (spend limit as configuration, in-flight as a retried rate limit); Todofy's
  `LLM_QUOTA` already backs off; Newsletter does not retry `RESOURCE_EXHAUSTED`, hence its 24 in-flight slots for 12
  concurrent items.
- Premises checked at runtime (step 4): when a settled ordinary call's estimate exceeds its caller's `per_call_usd`,
  or a private batch settles above its reservation (the request row holds the reservation until it settles), the
  Router upserts a row in D1 `budget_breaches` (migration 0009, one row per month, caller and kind; cleaned after 90
  days). Ops status shows `budget_calls_over_bound_month` and `budget_batches_over_reservation_month` and raises the
  WARNING `budget_premise_broken` while a call bound is still below the month's largest estimate or a batch breach is
  under a week old; Home has its labels and guidance. Raising `per_call_usd` clears a call breach and the gate
  re-checks the total.

## Remaining (next branch)

- The owner retired a real-bill reader (individual Console org, no Admin API), so `bill ≤ estimate` stays a named
  premise, as does the private callers' per-isolate in-flight count.

## After release

- The Model Router release applies migrations 0008 and 0009 and its receipt is clean (the two retired names need no
  repair); Home's drift check shows no difference.
- The next Newsletter, Todofy and Mailsort calls succeed; no caller reports `CALLER_INFLIGHT_LIMIT` in normal runs;
  the Router's ops status shows both budget counters at 0.

## Evidence

- Local Bazel (cloud container): `//model-router/...`, `//mailsort/worker/...`, `//dashboard/worker/...`,
  `//contracts/...`, `//tools:check`, `//tools/cloud-release/...`, `//tools/cloud-config/...` and
  `//.github/scripts/...` pass. The gate fails with plain findings when Newsletter's cap is raised to 50 or the yield
  to 95.

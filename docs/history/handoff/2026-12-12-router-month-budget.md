# One-month budget amounts in the Router

Branch: claude/project-thread-dp81qt
Status: merged
Archived: 2026-12-12

The owner raised December 2026's model budget for one month (2026-12-12): `private-jobs` may spend $60 this month
instead of $40, the total is $120 instead of $100, and January goes back to the base amounts on its own.

## Done on this branch

- `budget.json` may hold `months`: a UTC month (`YYYY-MM`) with its own `total_usd`, provider stops and callers'
  `cap_usd` / `yield_anthropic_usd`. `2026-12` sets total $120, Anthropic stop $115, `private-jobs` cap $60 and yield
  $95. Base amounts are unchanged.
- `budget.ts`: `providerStop(provider, now)` replaces the `PROVIDER_STOP_MICROUSD` constant; `callerBudget(app, now)`
  merges the month's cap and yield level; `callOverBound` and `capWindowStart` take the time. Callers in
  `generation.ts`, `private-batch.ts` and `ops.ts` pass the request's start time (Ops status: the time of the read).
- Gate: `budget_facts.py` writes `configs` (the base budget plus one per month, each whole); `Gate.lean` adds `Config`,
  `gateAll` (every config passes `gate`), `gateAll_fits` and a labelled `report`; `budget_gate.py` proves
  `gateAll configs = true` by `decide`. December: bounds 118.6 ≤ 120, stop 115 ≤ 120, yield 95 < 115.
- Tests: `budget.test.ts` checks each declared month applies in that UTC month only and the base everywhere else;
  `runtime-spend` and `runtime-callers` read the stop and caps for the current month instead of fixed numbers.
- Docs: contract README, Router design/deployment, Router AGENTS.
- The private submodule pin moves with the private application's matching change (its own handoff file has details).

## After merge

- The private change merged into the private main first; this PR pins its merge commit.
- After release: Router Ops status shows the Anthropic stop at $115 and `private-jobs` cap at $60 in December; from
  2027-01-01 UTC the base amounts again with no change.
- `months.2026-12` may be deleted any time in 2027 (it no longer applies); the gate keeps proving it until then.

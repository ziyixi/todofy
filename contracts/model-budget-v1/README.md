# Model budget v1

When the Model Router may start a model call. The owner sets one total for every model call per budget cycle, a month
long, from the day the provider's credit is refilled; the Router answers "may this caller start a call now?" before each
one. The rule, what it guarantees and why it needs an in-flight limit live in one Lean file,
[ModelBudget.lean](ModelBudget.lean). Nothing is generated from Lean.

## Rule

- An ordinary call starts only while the caller's recorded estimated spend in the cycle is below its cap and
  fewer than its in-flight limit of its ordinary calls are running (`AdmitOk`; `admitRule`).
- A reserved call (a private batch, priced at its most before it is sent) starts only while spend plus its
  reservation stays below the cap (`ReserveOk`; `reserveRule`). The reservation counts as spend until the call
  settles, so it takes no in-flight slot.

What it buys:

- `cycle_bound`: however calls start, finish and settle, a caller whose admission keeps the rule, whose ordinary calls
  each cost at most `M` and whose reserved calls settle at or below their reservation ends the cycle at or below
  `cap + inflight limit × M`.
- `no_inflight_cap_overshoots` and `spent_only_reserve_overshoots`: a rule that checks spend alone lets a burst of
  ordinary calls, or one large batch, overshoot any bound.
- `bill_within_budget`: when every caller keeps the rule, the declared bounds add up to at most the total, and the bill
  is at most the Router's estimate, the bill is at most the total.

## The Router

- Declaration: `model-router/settings/budget.json`, the one place a cap changes: the total, each provider's
  stop (Anthropic, OpenAI, Gemini) and, for every caller the Router admits, `cap_usd`, `inflight` and
  `per_call_usd` (and `private-jobs`'s Anthropic yield level).
- Cycle: `cycle` holds the total and when a cycle starts: `day` of every month (1 to 28), `time` and `utc_offset`. The
  owner's start on the 23rd at 16:00 UTC−08:00, when the Claude API credit is refilled (owner, 2026-12-25). The offset is
  fixed: with daylight saving time in California the cycle still starts at 00:00 UTC on the 24th, 17:00 on the wall
  clock, so a cycle is made of whole UTC days like the Router's usage page. The start must be a whole hour of UTC, since
  a private caller's calls are recorded per UTC hour. Spend is the sum of the recorded calls since the start, so a changed
  start counts again from the records; nothing is reset.
- `cycles` may give one cycle, named by the date it starts on (`2026-12-23`), its own total, provider stops and callers'
  caps and yield levels (`budget.ts` `callerBudget`, `providerStop`); every other cycle keeps the base amounts, so an
  owner's raise for one cycle ends on its own when the cycle does. A date on which no cycle starts is refused.
- Implementation: `budget.ts` `admit`, used by `generation.ts` for every generation on a limited provider and every
  private batch. `//model-router/worker/test:budget_test` checks it on every case below;
  `//model-router/worker/test:settings_test` checks that budget.json names exactly the callers the Router admits.
- Gate: `Gate.lean` + `budget_facts.py` + `budget_gate.py`, run as `//model-router:budget_gate_test` (the Router's own
  check, since shared code names no application): for the base budget and every cycle under `cycles`, each on its
  own, Lean proves by `decide` that the callers' `cap + inflight × per_call` add up to at most the total, that every caller has a cap and in-flight room, that each provider stop is
  within the total and that a yield level sits below the Anthropic stop (`gateAll_fits` turns a passing gate into
  `bill_within_budget`'s premise for each of them).

## Premises the Router cannot prove here

`cycle_bound` and `bill_within_budget` hold only while these do. The Router checks the first two on its own data as
calls and batches settle; nothing reads the bill (an individual Console organization has no Admin API, and the owner
keeps it), so the last two stay stated, not checked:

- Every ordinary call costs at most its caller's `per_call_usd` (`CallsBounded`'s first half). The Router bounds
  input and output size; tool loops and web search fees make the bound an estimate, not a proof. Checked: a settled
  ordinary call, through the Durable Object or the private stateless route, whose estimate is above its caller's
  `per_call_usd` is recorded (`budget.ts` `callOverBound`, D1 `budget_breaches`, migration 0009).
- A batch settles at or below its reservation (the second half): the reservation uses a token estimate of the text.
  Checked: a private batch whose final estimate is above the reservation its request row held until it settled is
  recorded the same way.
- Admission sees the caller's whole spend and in-flight count. Calls through the `router-v1` Durable Object are counted
  from D1 (running rows not past their time) and admitted one at a time per caller; a private caller's calls on the
  stateless route are counted per isolate, in the order they came (`private-holds.ts`), so a caller spread over several
  isolates may run more than its limit at once, and its spend is read from a five-minute cache. A private call whose
  caller stops waiting runs on for up to 20 seconds and records its actual cost if the provider answers in that time;
  else it is recorded once at its reserved amount, an estimate that is never evidence of a breach. A call the runtime
  ended before that is booked the same way by the isolate's next private request, a minute after the call's deadline;
  its cost is lost only when the isolate ends first. A private call that ran out of time or was answered without usage
  while its caller waited is recorded at its reserved amount too; another failure of unknown usage, like an unavailable
  provider's, counts at that amount in its isolate only.
- The bill is at most the Router's estimate (Router estimates ran about 25% above the Console bill in December 2026).

A recorded breach shows in the Router's ops-v1 status, so Home sees it: counters `budget_calls_over_bound_cycle` and
`budget_batches_over_reservation_cycle`, and the warning `budget_premise_broken` while either is above zero
(`budget.ts` `premiseReport`). A call breach stays until the caller's `per_call_usd` is above the largest estimate
recorded this cycle (the gate then checks the bounds still add up) or the cycle ends; a batch breach stays a week
after the last one. The check is evidence, never admission: it refuses no call.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `ModelBudget.lean`) and 146 admission
questions in micro-dollars: ordinary calls (`kind: call`) for caps of nothing, one dollar and thirty dollars and
in-flight limits of 1 and 12, with spend and in-flight counts below, at and above each; and reserved calls
(`kind: reserved`) whose reservation leaves room, exactly fills the cap or passes it; each with the rule's answer
`admit`. The exporter refuses to write cases that do not tell seven wrong rules apart from the contract's (spend at
the cap admits, no in-flight limit, in-flight at the limit admits, no spend check, reservation ignored, reservation may
fill the cap, reserved calls take a slot).

The same file holds 150 multi-step ledger traces (30 of ordinary calls only, 120 with reserved batches among them), each
step with the admission and the ledger after it; `//model-router/worker/test:budget-contract_test` replays them against
the Router's own store. The exporter also refuses traces that miss one of seven broken ledgers or end above the cycle
bound.

`bazel test //contracts/model-budget-v1:check` runs the proofs: warnings as errors, no declared axioms, every theorem
on Lean's three standard axioms only. The toolchain runs on Linux and macOS, x86-64 and arm64 (`@lean_toolchain`);
these targets are skipped on other hosts.

## Versioning

Changing the rule is a new contract version (`model-budget-v2`), with its own cases.

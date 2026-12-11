# Model budget v1

When the Model Router may start a model call. The owner sets one monthly total for every model call; the Router
answers "may this caller start a call now?" before each one. The rule, what it guarantees and why it needs an
in-flight limit live in one Lean file, [ModelBudget.lean](ModelBudget.lean). Nothing is generated from Lean.

## Rule

A call starts only while the caller's recorded estimated spend this month is below its monthly cap and fewer than its
in-flight limit of its calls are running (`AdmitOk`; `admitRule` is that answer).

- `month_bound`: however calls start and finish, a caller whose admission keeps the rule and whose calls each cost at
  most `M` ends the month at or below `cap + inflight limit × M`.
- `no_inflight_cap_overshoots`: a rule that checks spend alone lets a burst of calls overshoot any bound.
- `bill_within_budget`: when every caller keeps the rule, the declared bounds add up to at most the total, and the bill
  is at most the Router's estimate (an external fact, checked against the invoice), the bill is at most the total.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `ModelBudget.lean`) and one case per
cap (nothing, one dollar, thirty dollars, in micro-dollars), in-flight limit (1, 12), spend and in-flight count below,
at and above each, with the rule's answer `admit`. The Router's admission test will read them once its rule is an
exported function, and the platform gate will check every caller declares a cap, an in-flight limit and a per-call
bound that add up to at most the total (the next steps in `docs/history/handoff/2026-12-11-lean-contracts.md`).

`bazel test //contracts/model-budget-v1:check` runs the proofs: warnings as errors, no declared axioms, every theorem
on Lean's three standard axioms only. Linux x86-64 only (`@lean_toolchain`).

## Versioning

Changing the rule is a new contract version (`model-budget-v2`), with its own cases.

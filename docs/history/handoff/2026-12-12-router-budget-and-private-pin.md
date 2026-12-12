# Steady-state Router budget reallocation and private application pin

Branch: router-budget-and-private-pin
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

Reallocated $20/month of steady-state Router budget from `newsletter` (now using the Codex subscription route) to
`private-jobs` while keeping the base monthly total at $100, and pinned the matching private application commit.

## Completed

- `model-router/worker/src/budget.json`: lowered `newsletter` base cap from $35 to $15, raised `private-jobs` base cap
  from $40 to $60, and set base `yield_anthropic_usd` to $80 (strictly below the $95 Anthropic stop, proving
  `model-budget-v1` with caller bounds summing to $98.60 <= $100). Kept `months["2026-12"]` untouched to expire
  naturally at month end.
- `model-router/docs/design.md`: updated the documented `yield_anthropic_usd` threshold.
- Pinned the `private` submodule to the merged private foundation commit (steady-state budget alignment, separate
  static seed configuration, same-family extractor version compatibility, and archive text abstraction).

## Verification

- `bazel test //model-router:budget_gate_test //model-router:check //handoff:check //.github/scripts:docs_test`: passed.
- `bazel run @private//ci:handoff_privacy_cli`: 0 findings.

## After merge

- Wait for `CI gate`, `Private lane`, and the matching-SHA `Personal cloud reconcile` to pass on `main`.

# Show monthly provider and caller budgets in the Router overview

Branch: feat/model-router-budget-caps-overview
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Extend the owner usage response with the current UTC month's estimates and effective limits. Use the existing budget reads and progress component, independent of the historical filters. Do not change admission or provider settings.

## Evidence

The owner API and overview tests failed before implementation. All 87 local targets then passed, including the Router, proto and UI checks. The schema compatibility check found no breaking change. Reviewed the synthetic 1440 and mobile layouts. The tests cover UTC boundaries, a filtered chart with unfiltered budgets, reservations, zero, unavailable values and values over the limit. Verify the main Worker release. No provider calls or live budget updates are needed.

# Ops guardrails: live checks

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: dashboard, personal-mcp, ops
Check: owner: verify ops guardrails enforce T1/T2 limits in live ops round

## Remaining

1. The next push of a `claude/ops-fix-*` branch: the Private Bazel plan job's fix-gate step runs the gate (its codes,
   not `OPS_FIX_GATE_SKIPPED_NO_GATE`), with `.private-baseline` when the branch moved the pin.
2. The first Home ticks after the deploy: the GitHub Actions source reads the workflow listing and raises no
   `actions_workflow_disabled` while every expected workflow is enabled.
3. The next ops round: `ops_overview` carries instructions inside the window; a late rerun gets none, and its single
   check-in is refused without an item or a lower agent mode.
4. The brief's health lists no connection due, and Home's inbox has no `connection_renewal`, while every dated grant
   is far from its end.
5. A merge that touches one of the new areas shows in the next brief's infrastructure changes.

Archive this file once 1 to 3 have been observed.

## Disposition

The outstanding checks moved to `handoff/ops-automation-live-checks.md`. Consolidation does not establish live acceptance.

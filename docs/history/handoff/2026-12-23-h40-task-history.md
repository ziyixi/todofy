# Task completion history and bulk selection

Branch: codex/h40-task-history
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: tasks

## Done

- The Undo notice carries the original completion request ID. The Worker checks its receipt and result etag and withdraws exactly those native history rows with the change to task state, including recurring tasks and descendants.
- Plain reopen preserves history. Imported and unrelated occurrences survive Undo.
- Bulk actions skip missing tasks. Complete also skips tasks already done. Both clients use the selection rules from task lifecycle v3 alongside v2's task tree and Undo order.

## Evidence

- Before the fix, a synthetic completion followed by Undo left one GTD completion. The client did not send the original ID and the shared batch planner chose a deleted or completed root. The added cases now pass.
- Bazel ran uncached Worker runtime and contract replay, web unit tests and eight browser cases for Undo, bulk actions and Plan completion. The v3 Lean contract, parity, Mac source checks, changed client and Worker type checks and lint passed.
- Proto lint, schema and compatibility checks passed against the branch base. Native Mac build and XCTest require Mac CI.

## Merge order

- Independent of editor and refresh changes. The Worker accepts requests from older clients. Those clients preserve history until updated.

## After release

- Verify Mac CI and use synthetic tasks to check that Undo removes the recorded completion while reopening later leaves it in history.

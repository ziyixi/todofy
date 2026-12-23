# Task lifecycle v3

[TaskLifecycle.lean](TaskLifecycle.lean) adds two rules to the unchanged
[v2 task tree, dependencies and Undo order](../task-lifecycle-v2/README.md).

Before grouping a selection by its top-level roots, both clients drop IDs that no longer exist. Complete also
drops a task that is already done. The surviving IDs stay in selection order. The web and Mac tests read the
exported cases in [the shared fixture](../../tasks/parity/fixtures/undo-plan.json).

A plain reopen leaves completion history intact. The notice's Undo sends the original completion request ID
and the resulting task etag. That action withdraws only native occurrences recorded by this request, including
any open descendants completed in the same action. An imported occurrence survives every Undo. The Worker
validates the root and etag against its receipt, then writes the reversal and history change in one D1 batch.
For a recurring task, restoring its schedule must also match the date in the original occurrence.

Run `bazel test //contracts/task-lifecycle-v3:check //tasks/worker/test:runtime_lifecycle-contract_test //tasks/parity:check`.
The Worker exercises the exported history cases through its HTTP API. The mappings to dates, Focus rows and
reports have additional runtime tests.

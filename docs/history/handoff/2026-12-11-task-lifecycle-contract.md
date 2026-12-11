# Hold the Tasks lifecycle and its Undo to a Lean contract

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `contracts/task-lifecycle-v1/TaskLifecycle.lean`: what edit, complete, reopen, delete and undelete do to a forest of
  tasks and their dependencies (fresh or stale etag), and what the web app's Undo gives back (an edit's Undo writes the
  earlier value, a completion's reopens, a deletion's undeletes, a batch is the single calls in order, undone newest
  first). Proves for every forest and call: a refused call changes nothing; a deleted task stays deleted except through
  an undelete of its own deletion time; an edit touches only the title; a completed task waits for nothing; a reopened
  task has open ancestors. Checks Undo on sample forests by `decide` and on every exported trace.
- 100 traces (1,497 calls, 125 Undos); the exporter refuses unless each of 13 planted broken lifecycles is caught and
  every answer kind appears. `//tasks/worker/test:runtime_lifecycle-contract_test` replays every trace against the
  real Worker in workerd and compares each answer and the D1 rows.
- Two Undo bugs fixed in `tasks/worker/src/task-write.ts`:
  - Undo of completing a parent reopened only the task and its ancestors; subtasks the same completion closed (and
    their Focus rows) stayed complete. Reopening now also reopens live descendants carrying the task's completion
    time; a subtask completed at another time stays complete.
  - An undelete restored a dependency onto a task completed since the deletion, breaking "a completed task waits for
    nothing"; that dependency now stays removed.

## Remaining (next branch)

- Undo of a completion does not bring back the dependencies the completion removed (restoring them needs cycle and
  limit checks).
- An undelete can leave an open subtask under a parent completed since the deletion (recorded as the theorem
  `undelete_under_completed_parent`); decide whether to refuse it or close the subtask.
- The 10-second undelete window exists only in the web app; the server's `UndeleteTask` has no time limit.
- Not modelled: recurring completion, moves, Undo of fields other than the title, the web hook choosing a batch's
  targets (`targets` is stated in Lean but not replayed).

## Evidence

- Local Bazel (cloud container): `//contracts/task-lifecycle-v1:check`, the replay test (112 s), `runtime_tasks_test`,
  `runtime_focus_test` (a new test for the subtask Undo), Tasks lint and typecheck, `//contracts/...`, `//tools:check`
  and `//.github/scripts/...` pass.

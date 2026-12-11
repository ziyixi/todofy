# Task lifecycle v1

What completing, reopening, deleting, undeleting and editing a task does in the Tasks Worker
(`tasks/worker/src/task-write.ts`), and what the web app's Undo gives back (`tasks/web/src/useTaskActions.ts`: an
edit's Undo writes the earlier value, a completion's reopens the task, a deletion's undeletes it, a batch is the single
calls in order, undone newest first). The rules and what they guarantee live in one Lean file,
[TaskLifecycle.lean](TaskLifecycle.lean). Nothing is generated from Lean: the Worker stays hand-written and its test
replays the traces Lean exports.

## Rules

- Every call but an undelete answers not found for a deleted task, then checks the etag (a stale one is a conflict).
- An edit changes the title (and the revision).
- A completion closes the task and every open task below it with one time, and removes the dependencies those tasks
  have. Completing a complete task is refused.
- Reopening opens the task, the tasks below it that its completion closed (they carry its completion time; a subtask
  completed at another time stays complete) and its complete ancestors. Reopening an open task is refused.
- A deletion stamps the live subtree, and every dependency it has or is waited for by, with one time.
- An undelete clears exactly that stamp under the task, parents first; a dependency comes back only when both its
  tasks are live and its waiting task is still open. It is refused for a live task and for a task whose parent is
  deleted.

## Guarantees

Lean proofs over every forest and every call:

- `refused_changes_nothing`: a refused call changes nothing.
- `deleted_stays`: a deleted task stays deleted, with its deletion time, through every call but an undelete;
  `undelete_only_its_stamp`: an undelete brings back only tasks one deletion removed, with that deletion's time.
- `edit_only_title`, `completed_waits_for_nothing`, `reopen_opens_up`: an edit touches only the title; a completed task
  waits for nothing; a reopened task and its ancestors are open.

Kernel-checked on sample forests: `undo_complete_sample`, `undo_complete_leaf_sample`, `undo_delete_sample` and
`undo_batch_sample` give every task back exactly (a completion's removed dependencies stay removed);
`earlier_deletion_stays`: a subtask deleted earlier stays deleted when its parent comes back, and cannot come back
first; `batch_stops_at_refusal`. `undelete_under_completed_parent` records an allowed state: undeleting an open subtask
whose parent completed meanwhile leaves it open under a complete parent (an update also keeps a child under a parent
completed since).

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `TaskLifecycle.lean`) and 100 traces:
a forest of three to six tasks with up to three dependencies, about 15 calls (single calls with fresh and stale etags,
Undos, batches with and without their Undo, and the deletion orders above), and after each call the answer and every
task's title, completion, completion time, deletion time, revision and every dependency's deletion time. Times are
call numbers: call `k` writes time `k + 1`. `//tasks/worker/test:runtime_lifecycle-contract_test` creates each forest
through the API, sends every call to the Worker in workerd and compares the answer and the D1 rows after it (a stored
time is named by the call after which it first appears; a revision counts from the forest's creation).

Before writing the cases the exporter checks, on every state, that completion and its time agree, no live task sits
under a deleted one, and no live dependency names a deleted task or waits for a complete one; that every Undo in the
traces answers ok and gives every task back (from states where every complete task's live descendants are complete);
and that they have teeth: Workers that reopen only the task and its ancestors, reopen subtasks completed at another
time, skip complete ancestors, complete the task alone, keep a completed task's dependencies, complete on a stale etag,
edit a deleted task, keep the dependencies on a deleted task, undelete deletions of other times, undelete under a
deleted parent, bring back a dependency whose other task is deleted or whose waiting task completed since, or undelete
without a new revision each answer differently on at least one trace.

`bazel test //contracts/task-lifecycle-v1:check` runs the proofs (`contract_proofs`: warnings as errors, no declared
axioms, every theorem on `propext`, `Quot.sound` and `Classical.choice` only). The Worker's test runs in Tasks' own
`check`. The toolchain is Linux x86-64 only (`@lean_toolchain`), so these targets are skipped on other hosts.

Not covered yet: moves, recurring tasks (a completion moves their dates; Undo writes them back), Focus queue rows, an
etag-checked Undo of an edit over other fields, request replay, and the web app's choice of which selected tasks a
batch writes (`targets` states it; the hook is not replayed).

## Versioning

Changing a rule is a new contract version (`task-lifecycle-v2`), with its own cases.

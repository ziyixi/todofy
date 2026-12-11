# Give a completion's Undo its dependencies back, and never restore one into a cycle

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `contracts/task-lifecycle-v2` replaces v1: reopening gives each task it reopens with the completion the
  dependencies that completion removed (they carry its time), on prerequisites still live; a reopen or an undelete
  brings dependencies back in their order, each unless its prerequisite already waits for its task (it would close a
  cycle). New proofs `removed_dependency_follows_its_stamp` and `restore_skips_a_cycle`; the exporter now requires every
  Undo in the traces to give back every dependency too, the traces start without cycles, and three more broken Workers
  (no dependencies back, every lost dependency back, one on a task deleted since) must answer differently.
- `tasks/worker/src/task-dependencies.ts` `restorableDependencies` / `restoreDependencies`: read the removed
  candidates and the live dependencies in one batch, skip any that would close a cycle, write exactly the rest.
  `reopenTask` uses them (and answers the restored dependencies), `undeleteTask` too (same rules as before, plus the
  cycle guard: a dependency added while a task was deleted could make one).
- `tasks/worker/test/runtime/planning.test.ts`: a completion's Undo gives the dependency back; one that would close a
  cycle (added through a waiter that stopped holding while the task was complete) stays removed.
- `tasks/docs/design.md` Undo paragraph.

## Evidence

- Lean: 100 traces, 1,616 calls; all invariants and Undos hold, all 16 broken Workers caught.
- Local Bazel: `//contracts/task-lifecycle-v2:check`, `//contracts:check`, Tasks runtime lifecycle-contract (replays
  every trace in workerd), planning, focus and tasks tests, `//tasks/worker:lint`, typecheck, parity and
  `//.github/scripts:audit_test` pass.

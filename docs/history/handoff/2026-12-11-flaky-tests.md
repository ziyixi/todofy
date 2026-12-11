# CI flakes fixed at their causes

Branch: claude/project-thread-w41q3w
Status: merged
Archived: 2026-12-11

## Done

- Links CPU (`links/worker/test/runtime/cpu.test.ts`): a step of the backup's second copy is one run, so its "median" is
  a cold reading. It read 7.13-7.37 ms on runners four times against the 7 ms warm bound; it now has its own 8.5 ms
  bound, which a 5 ms injected regression still fails (4.6 + 5 > 8.5).
- Tasks CPU (`tasks/worker/test/runtime/cpu.test.ts`): an isolate's first request carries module and route warm-up and
  read 10.03-10.47 ms on runners. The first request of each run is held to 12 ms, the others to Free's 10 ms cold and
  8 ms warm, through one `expectRequestBounds` helper instead of six inline loops.
- Home web (`dashboard/web/src/test/setup.ts`): `findBy*`/`waitFor` gave up after testing-library's 1 s while a loaded
  runner took 1.25 s to render ItemsView. `asyncUtilTimeout` is 3 s, still under the 5 s test timeout.
- Platform reconcile (`platform/tests/deployment/test_reconcile.py`): the test set the wake event 50 times without
  yielding, so the controller's thread could still be at `suspend`. It now waits up to 10 s for the checkpoint to move.
- Restore tools (`tools/backup-restore/restore-kit.mts`): a failed local wrangler command (`--local`) prints the last
  2,000 characters of its stderr, colour codes stripped. Remote commands stay silent, and so does `has()`, which expects
  failures. This is a diagnostic, not a fix (see Open).
- The private application: its UI tests get the same 3 s `asyncUtilTimeout`, and one slow test that reads no clock gets
  a long timeout. Both are in the private repository's own PR.

## Open

- Mailsort `runtime_backup_test` and Watch `runtime_restore_test` failed twice on 2026-12-10 with
  `wrangler r2 object get failed`. The cause is not found: 300+ local gets against a live Miniflare holding the same
  persist directory, sequential and parallel, never failed. The next CI failure prints wrangler's own error: start
  there.
- Todofy's retention tests timing out in one run were not a flake: that branch changed the no-action phrases that
  retention's auto-dismiss query reads.

## Checks

- Lint for each changed package, the touched non-CPU tests and the backup/restore tests of every app that uses the
  restore kit pass locally. CPU tests are not meaningful on a shared local machine; CI runs them.

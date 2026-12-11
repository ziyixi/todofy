# CI flakes fixed at their causes; critical paths of eleven apps tested (first batch)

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

## Critical paths tested (first batch)

Each app's critical paths (data loss, duplicate side effects, auth, budgets, backup/restore, schedulers) were listed
against the tests that really assert them; only the uncovered ones got tests. Most apps were already well covered.

- Tasks: update masks and stale etags on delete/complete/reopen, two tabs completing one recurring task, Undo of a
  recurring completion and of a delete whose project is gone, TaskInbox replays at the daily cap and simultaneous
  deliveries, a half-converted mail whose task the owner deleted, Access with real signed tokens and CSRF/Origin on
  writes, and the jobs object's wake when D1 is down.
- Home: a later run can no longer end a timed pause in force sooner (bug fixed, refusal `pause_in_force`, design
  §12); HomeState refuses the ops entrypoints, inbox, switches, undos and passkey ceremonies during a restore.
- Fleet: a forged, retargeted or misattributed report stores nothing and takes no sequence number.
- Storage: a cleanup purge deletes only the trashed revision; BackupObjects refuses every call during a restore.
- Mail Hero: intake refusals before anything is reserved, R2 write failures and lost settles; delivery retries keep the
  frozen bytes and Idempotency-Key, Retry-After pacing, expired leases, changed payloads never sent, the retry window.
- Todofy: a Model Router answer cut off mid-body (Pyodide `JsException`) is now a retryable `summary_failed` instead of
  an escaped exception that left the mail in `summarizing` and, after three alarms, in `failed_summary` (bug fixed).
- Mailsort: a retried undo, legacy review answers and example deletion write Gmail once.
- Recall: snapshots leave R2 only after Dropbox confirmed text and screenshot; a retried page deletion never deletes the
  page recorded since.
- Watch: a retried notification sends the frozen bytes after a rename; respelled private hosts and hostile redirects are
  refused; a retried watch deletion never deletes the watch made again under its ID.
- Model Router: caller refusals on every machine path, private batch reservations at the provider cap, provider status
  mapping, a batch it could not register is cancelled.
- edge-auth: the owner-app preset (six apps) against real signed tokens, key cache, mutation Origin/header/JSON checks.
- Personal MCP: the owner's operations connection passes only tightening commands and well-formed approvals.

## Next

- Second batch: Newsletter, Codex gateway, platform, Python packages, and the private repository's areas outside its
  Lean work.
- Storage: an object rewritten in the trash keeps its cleanup batch from ever finishing (nothing wrong is deleted).

## Checks

- Lint for each changed package, the touched non-CPU tests and the backup/restore tests of every app that uses the
  restore kit pass locally. CPU tests are not meaningful on a shared local machine; CI runs them.

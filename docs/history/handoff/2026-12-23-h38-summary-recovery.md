# Restore the summary ledger before accepting writes

Branch: codex/h38-summary-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: todofy, backup, rebuild

## What changed

- The coordinator checks the D1 host before mail intake, owner and Mail methods, Newsletter reports and failure counters, canary reads, retry runs and alarm work. Home reports maintenance while the ledger is unavailable. The guard remains usable. Processing pauses, deployment maintenance and the daily backup hold retain their roles.
- The existing root manifest, rowid ordering, daily clock and 42-copy retention stay in place. A backup can predate later table removals. Only a named table with a later removal in the applied migrations is omitted. The final D1 transaction replays the saved-model rewrite for an earlier backup. The schema test checks both rules against the actual migrations. The offline restore tool remains available.
- The account drill uses a synthetic mail that requires review, its owner decision and the original request ID. It checks all D1 rows in both directions before and after replay, rejects conflicting content, then accepts a new event. The four object-local scheduling and cursor tables are identified separately.

## Merge order

Land the shared D1 host and the account clock correction first. Preserve other applications' additions to the drill and retest the combined tree. The application needs no new binding, deployment setting or migration.

## Local evidence

Only synthetic data, local workerd, test credentials and fake dependencies were used. Bazel ran with `--jobs=2 --local_test_jobs=1 --nocache_test_results`.

- Before integration, an authenticated delivery received 204 while Storage had no Dropbox and again with an interrupted restore marker after restart. Both now return 503 without a ledger write. The retirement test first rejected a valid earlier snapshot and now distinguishes an applied later removal from an unknown or earlier migration.
- `//todofy/faults:fault_test` passed all 50 tests at `SERVICE_TEST_TIME=09:58`. The first run crossed the 10:00 daily slot during two R2 failures and reported `job_too_late`. Those fixtures now reserve their full retry window. The original long D1 outage still stores the paid answer once.
- `//todofy/tests/runtime:own_server_test` loaded a real synthetic backup into a separate Worker through R2. An invalid middle part left the ledger closed. Once the part was repaired, the Worker lost power and its object state, resumed by the D1 marker and matched all ten tables. A separate 0016 root manifest exercised the 0017 rewrite and preserved the settings version.
- The unfiltered `//tools/rebuild-drill:check` and a focused cross-midnight `//tools/rebuild-drill:drill` at `SERVICE_TEST_TIME=19:30` passed with the corrected shared account clock. No ledger difference was exempted. The local combined run used the six application cases in this checkout. `//packages/backup-kit:check` passed, including 119 unit tests.
- `bazel test //todofy:check //.github/scripts:audit_test //.github/scripts:docs_test` passed all 41 targets against the local D1 prerequisite, including the 42 own-server, 64 core and 101 paired runtime scenarios. `bazel build //todofy` passed. The combined checks with other recovery groups remain a separate integration step.

## After release

Check the normal main gate and reconciliation, the next backup and second copy, and the absence of a persistent maintenance signal. A real recovery or persistent binding change needs a separate owner decision.

# Fewer, faster tests

Branch: claude/project-thread-r3d87i
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Tests that repeated another test, or only restated the implementation, are gone, and tests that each started their own
Bazel target, workerd or compiler now share one. Each removal was checked by breaking the source: a file's functions,
conditions and constants were mutated one at a time, and what the old tests caught the remaining ones still catch.

- An app's Worker has one `unit_test` and one or two workerd targets (`runtime_test`, `runtime_cpu_test`) instead of one
  target per file; `worker_tests` of `tools/service-kit/worker.bzl` makes them the same way. A new test file needs no
  new target. Money still has a target per file until it takes `worker_tests`.
- `//proto/scripts:rules_selftest` compiles the module once for all its cases (380 s of CPU before, 17 s now).
- Every test harness runs its Worker on production's compatibility date
  (`.github/scripts/test_wrangler_configs.py` holds it).
- The new-app test stages only what the generators read, so an ordinary change to an app no longer reruns it.
- The audit tests read the repository once per run and wait one second, not the real retry delays.
- The workflow tests compare no workflow with its retired versions any more (the single-path conditions, the old plan
  step, the retired jobs and variables), and a table of rows is gone where a product over every value covers it. Some
  1,300 changed or deleted lines of five workflows are caught as before.
- Checks of restore, backup and sign-in that could be removed without a failing test now have one: a part key that
  leaves the download directory, a failed `wrangler`, a backup that goes on in a later step by key, a manual backup's
  failure count, a listing that does not end, and the limits of the signing-key cache.
- `todofy/tools/legacy_migration`, the import of the retired Go service's data (done on 2026-09-30), is removed with its
  tests. The imported rows, their backups and `mail_reminders` stay.
- No production code changed.

## Evidence

The public Bazel tests passed locally on the merged tree, but for `//recall/extension/test:options_browser_test`, which
needs WebKit's system libraries and runs in CI. The pull request has the counts before and after.

## After release

Record the workerd and browser times again after some twenty main runs
(`python3 tools/bazel/ci/metrics.py durations --output tools/bazel/ci/test_durations.json`): the times of the new targets
are estimates from a local run. A wrong one only makes the shards less even.

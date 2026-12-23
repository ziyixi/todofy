# Rebuild mail before taking new deliveries

Branch: codex/h38-mail-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: mail-hero, rebuild, backup

## Done

A new Mail Hero coordinator with a second-copy binding checks the namespace before it accepts mail. An existing inbox,
a nonempty bucket or an installation without the binding keeps its previous startup path. A successful listing with
no complete v2 manifest opens intake. Storage reports a missing connection, an ongoing restore or denied access
separately. Each keeps intake, changes, delivery and backup closed and schedules the next check in five minutes.
Removing the binding in a release ends an unfinished restore without clearing any partial data.

The coordinator checks mail files as R2 takes them, resumes ordered D1 pages and restores its job and intake ledgers.
A damaged mail file is counted separately. A valid file that R2 did not take stays due. A new migration that the
release lacks blocks the import. The overview and Ops show the hold. Ops also reports the number of missing files.

The rebuild drill runs a loopback receiver and a synthetic Dropbox. It reads every restored delivery, including
resends with the same subject, and checks frozen bytes, attempt counts, attachments and the original message.
The bookshelf still completes due cleanup before the old account is recorded. The new account compares all rows
in both directions before resuming the paused target. Only two held events may arrive, each once with its own ID,
body, target and credential. A new letter gets its own event.

## Evidence

- The workerd restore checks include denied access followed by recovery, no binding, a confirmed empty namespace,
  a nonempty store, damage, an interrupted D1 import, a missing migration and explicit withdrawal of the binding.
  In the R2 refusal test the stream had no reader and blocked the Alarm beyond 30 seconds. Cancelling it kept the
  file checkpoint at zero with no missing files or premature rows. The next attempt restored all bytes and metadata.
- At 10:30 UTC the drill crossed Home's daily 16:00 mail canary. The receiver saw a new canary before release and the
  target and counters changed. No drill test depends on that extra input. Both test accounts now set
  `CANARY_ENABLED=false` for Home only. The canary tests and production configuration are unchanged.
- The same clock exposed an account restart that double-counted the test time offset. A synthetic connection was
  85,643,352 ms ahead of its account. The fixed-clock runs used the shared clock correction locally.
  The preceding drill change owns that correction.
- At 10:51 UTC two twenty-minute clock advances crossed a 30-minute backup lease. The runner had written
  44 files, then reported `native_backup_not_ready`. Only the earlier empty snapshot was available.
  During that lease, the old account now follows `backup_active` in one-second steps instead of jumping.
  The 10:51 run then restored an 8.7-hour-old full copy in 5.3 simulated minutes.
- Resuming during lifecycle once took 612 seconds. The next repair pass began at 602 seconds, after the usual
  ten-minute interval. The drill now waits up to that interval for the repair phase and an armed Alarm,
  checks again for zero requests, then resumes the target. Each delivery still has five minutes.
- Bazel ran with `--nocache_test_results --jobs=2 --local_test_jobs=1`. `//mail-hero:check` passed 60 targets,
  including 10 restore cases, 17 fault tests on each runtime and the separate canary test.
  `//tools/rebuild-drill:check` passed all three targets. The default run and `SERVICE_TEST_TIME` at 10:30,
  10:51 and 19:30 UTC each passed eight checks for six apps. Both `unexplained` and `cameBack` were empty in
  every report. The default clock had zero offset. The same local checkout carried the shared clock correction
  for those checks, outside this branch's commits.
- Mail Hero recovered nine messages, ten receipts, eight deliveries, six attempts and 26 files, including
  attachments. Its copy was 8.9 hours old in the default run. Mail service returned 5.3 simulated minutes
  after the connection in all four runs.
- `//handoff:check`, `//.github/scripts:docs_test` and `//.github/scripts:audit_test` passed. The four audit
  shards reported 659 tests, including two skips.

## Merge order and remaining work

The shared host changes are integrated. The overview keeps the current unresolved-delivery counter.
The combined account test restored all nine applications and passed all eleven cases, including post-snapshot
delivery. At 10:51 UTC the full drill, unit tests and handoff ran together in 42 passing targets.
The account-wide recovery documents follow separately.

## After release

Review the matching release checks and normal Ops status. Only a separate authorized recovery can establish live
mail delivery, second-copy availability or recovery time. These checks used only invented input and local bindings.

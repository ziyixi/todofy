# Automatic recovery for Links

Branch: codex/h38-link-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: links, backup, rebuild

## What changed

- The shared D1 host finds the latest complete backup, pulls a second copy when needed and restores only an empty database. A D1 transaction checks for concurrent rows and creates a marker naming the backup. Checked batches can replay after a lost response. The last transaction applies the app's cleanup and removes the marker.
- Links uses that host in its existing Alarm. Owner and program calls check readiness after authorization. Public redirects keep their original single read. Incomplete recovery blocks manual backups. The old Links command-line restore path and its build references are removed.
- D1 backup calls now use the existing Worker deadline. The final backup step checks each stored part's presence, size and SHA-256 metadata before publishing. The application, shared package and drill documentation describe these paths.

## Ordering and scope

Land this host before other D1 clients adopt it. This change keeps the existing object, database, backup layout, retention periods and second-copy binding. It does not switch resources, initiate a real restore or read a live backup.

## Local evidence

All tests used synthetic data and Bazel with `--jobs=2 --local_test_jobs=1 --nocache_test_results`.

- Before the fixes, four unit cases reproduced a blocked backup after 30 seconds and publication after a part disappeared, changed size or changed digest. A D1-specific case also checks the previous latest pointer stays intact.
- Before the API checks, both authorized callers could write while a marker existed. They now receive HTTP 503 and `RESTORE_RUNNING`. Invalid owner CSRF still fails first. Local workerd restored 600 links, 2,400 valid revisions and 30 request records, removed two surplus revisions and accepted the next edit and creation at their expected revision numbers.
- Additional failing cases covered older migrations, missing columns in a current backup, stale readiness after rebinding D1 and the idle one-hour check delaying an active five-minute pull. The fixed host follows the active copy's own deadline with no intervening request.
- `bazel test //links:check //packages/backup-kit:check //packages/backup-copy:check //tools/rebuild-drill:check //.github/scripts:audit_test //.github/scripts:docs_test` passed all 33 targets. The unfiltered drill served Links again 5.2 simulated minutes after Storage reconnected and restored 903 links and 907 revisions. On the next write the five expired request IDs were removed as specified. No unexplained differences remained.
- The shared backup package passed 116 unit cases. The six synthetic backup cases from `//model-router/worker/test:runtime_test` passed with the app's own binding limits and empty-database checks.
- `bazel build //links` passed. The separate legacy owner-tool check on macOS reproduced a path comparison issue in `//tools/backup-restore:restore-kit_test`. The fixture expected the temporary directory's alias. The process used its canonical path. The independent fix in #1215 resolves the fixture path. This branch contains no changes to the shared command-line tool or its tests.

- After integrating #1217 and #1218, the uncached checks for Links, the rebuild drill, the owner restore tool, the backup and copy packages, and handoffs passed all 36 targets. The drill had no app filter.

- The wider CI run exposed two simulated buckets that returned keys alone. This reproduced locally in 21 Home and 11 Storage unit cases. Both fakes now list object size and the metadata requested by the caller. The retention test checks a single scan of the new prefix followed by a single scan of the root and one delete. The 968 and 298 unit cases passed in a 14-target uncached run. Home and Storage workerd suites and the Storage CPU test passed separately, 3/3.

## After release

Check the normal main gate and reconciliation. Home should show the daily backup, its second copy and no maintenance signal for a populated database. Any binding change or live restore remains separate owner work.

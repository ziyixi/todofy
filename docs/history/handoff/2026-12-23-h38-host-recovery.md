# Exercise host recovery from synthetic backups

Branch: codex/h38-host-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Changes

Reconciled the saved host recovery work through `c96ef2e3` with the current drill. The old and new accounts keep
the bookshelf cleanup and both checks on missing rows. The host services use the existing early-start step to
try recovery before Dropbox is connected. The code backup runs against local Git repositories, exports release
files and restores from the script bundled in the synthetic copy. Its test driver preserves production HTTPS checks.

A restored KV namespace keeps only the uploads its entries name. New observer disks start their sequence from the
current Unix minute. The backup is due at 18:20 UTC after the normal morning edition. The installer waits up to
one hour for Storage, stops immediately on other faults, and checks live settings before starting a restored engine.

## Evidence

All local tests used Bazel without cached test results, two build jobs and one local test job. The KV crash tests
caught the fake server closing the connection before the child exited. The child recorded cleanup as skipped and
the slot as complete. The server now waits for the child's exit at the injection point. Both crash tests passed
six consecutive runs. An installer retry with one second left now waits that second without launching another job.

A cross-midnight run initially treated two machine timestamps as stale and spent two extra simulated hours
waiting. In the meantime, background archive retries updated two rows after the backup. The drill converts the
two timestamps to the account clock and compares the stopped writer's data with all restored rows before restarting.
Delivery checks, the next backup and restart still run on the recovered database.

At startup the Worker shim also applied the test clock offset twice. The old account's first Storage connection
was over eight hours ahead of the request in a 19:30 run. The drill now checks that each connection timestamp
falls within its request window. Worker setup receives the account offset once.

With the separate local Go portability fix applied for verification only, the full rebuild passed all nine checks
at the ordinary clock, 08:49 and 19:30 UTC. All eight applications came back with both difference lists empty.
The application, service catalog, bootstrap, code backup, audit and documentation checks were run locally.
The dashboard, Fleet and Storage suites passed all 62 targets.

## Integration

The temporary Go files are excluded. This base alone cannot build the observer on macOS because its filesystem
statistics differ from Linux. The long Unix socket path and the full-disk fault test also fail on this Mac. Land
the separate platform fixes before this group, then run the host checks and the full drill in Linux CI, including
the container and AppArmor checks that Bazel skipped here. Follow with the remaining rebuild groups before updating
the shared recovery runbook.

## After release

Check the next scheduled backup and observer reports through normal monitoring. No actual account, backup,
delivery, installation or deployment was used for these tests.

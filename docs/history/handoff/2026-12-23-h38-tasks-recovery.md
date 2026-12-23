# Recover Tasks from an empty database

Branch: codex/h38-tasks-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Changes

Integrated the Tasks part of the saved recovery work on top of the shared D1 host. A partially restored database
blocks Tasks and Inbox traffic. Existing access checks run first and the separate mail proxy remains available.
The backup now includes reminder preferences. A scheduled wake transfers old settings even if no device remains,
retains them through a failed D1 write and honors a restored preference. The original migrations, manual recovery
tool, previous copy formats and lifecycle contracts remain in place.

## Evidence

Local Bazel tests used synthetic data, disabled test result caching, two build jobs and one local test job.
Before the fix a partial database answered 200 and maintenance was false. Tests now require 503, Inbox refusal,
maintenance and no early writes. A prior-migration copy restores the defaults and repairs orphan references.
A stale edit still returns 409, a client holding an old cursor sees new changes, and the next backup completes.

The six-application drill passed seven checks each on the ordinary clock and at 03:30, 08:49, 10:30 and 19:30 UTC.
Both difference lists were empty in all five runs. The 24 tables held 2,272 rows at the backup, including 1,108 tasks,
1,133 request receipts and two completions. Recovery took 5.2 to 5.3 simulated minutes after connection.
The label index was rebuilt. The old change feed, push key and job start time were replaced.

After the 10:00 UTC copy the account can collect another pair of daily counts. At 19:30 the same local day
was recounted. Both scopes, all fixed fields, and both rolling counts computed from the recovered source rows
matched. At 03:30 recovery began on a later local date and neither past count was invented. Every row in the
copy was compared exactly in both cases.

Initial fault fixtures assumed a new account could write before Storage answered and that an empty store backed
itself up. They now establish real tasks first and exercise the outages independently. Both fault suites passed.
The final focused run passed all 18 targets, including both lifecycle contracts and client parity. The browser drag and board tests failed once during response teardown and
reload respectively, then passed on an unchanged rerun. Those observations do not establish a browser fix.

## Integration

Land the shared D1 recovery and initial Worker clock changes first. Local integration used temporary D1 files from
`ef8f0d9b` and the Worker clock correction from `6b558e94`. They are excluded from this commit. Retest the combined drill and application on the integrated tree.

## After release

Confirm the next scheduled backup and second copy through normal status. No live data, accounts, credentials,
backup downloads, messages or deployments were involved in the rehearsal.

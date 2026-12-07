# Unreadable daemon state starts as a warning

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-07

## Done

- Why: on 2026-12-07 around 14:00 PT three `daemon_*_unknown` critical items appeared and cleared again by 15:30 PT;
  `unknown` means the observer could not read the unit's state (timeout, unreadable or malformed reply), not that the
  service stopped. As critical items they would wake Duet's light read (Duet brainstorm item D2).
- `fleet/worker/src/health.ts`: `daemon_<name>_unknown` is a warning while its current run is younger than
  `DAEMON_UNKNOWN_GRACE_MS` (one freshness window, 10 minutes), then critical like every other daemon state. A run's
  start is the newest `changes` row that added the code (`state.ts`); a start no longer known counts as long-standing,
  which keeps the old behavior. Every other code keeps its severity.
- `contracts/ops-v1/README.md`: the Fleet row says so.

## Evidence

- `fleet/worker/test/report.test.ts`: warning inside the window, critical past it and with no known start, a failed
  daemon still critical. Fleet unit (85) and runtime (18) vitest, tsc and eslint pass locally.

## Remaining

- None. The cause of the 12-07 unknown readings was not investigated further: they cleared on their own.

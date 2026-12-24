# Say who must not report a list of scheduled tasks

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## Done

- `schedule_sync` stops every task its list leaves out. An assistant whose scheduler holds only alarms has no task to
  list, so one call would stop them all. The tool's text said so until it was shortened; it says so again, and a test
  holds it there.
- The guide's way back names what the two messages to the assistants need, as seen on 2026-12-23: the one that takes back
  turns its own tasks or alarms on, a task's own prompt reports its start and end, and the other one stops its alarms.
- The rebuild drill of Storage failed when it started outside 17:00 to 23:13 UTC. It always called `namespace_days` lost,
  but its rows are missing only when a UTC day began after the 06:13 backup. `apps/storage.ts` now compares the days with
  the copy's.

## Evidence

- `//tools/rebuild-drill:drill` failed in this branch's first CI run, started at 00:14 UTC. With the fix it passed here with
  `SERVICE_TEST_TIME` at 00:14, 10:00, 19:30 and 23:58.
- Read in `worker/src/schedules.ts` (`sync`). It has not happened live.

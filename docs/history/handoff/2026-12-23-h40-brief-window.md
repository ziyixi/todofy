# Keep reports and task edits across delayed morning briefings

Branch: codex/h40-brief-window
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

A full read without an explicit start uses the earlier of the normal day and the start of the previous
completed run. It looks back at most seven days, excludes the current slot and uses one day when the
schedule is unavailable. Light and explicit reads keep their original windows. No new storage is needed.

All five new synthetic cases failed before the change. They cover a two-minute delay, three hours,
a missed day, repeated reads and a bounded window. All 18 fresh targets passed, including the running Worker,
the task and guide tests, assistant compiler and handoff. Follow the normal release. No live alarms were run.

# Branch cleanup: first scheduled run

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: ci, docs
Check: actions: branch-cleanup.yml since=2026-12-28 event=schedule

## Remaining

1. The Branch cleanup workflow's scheduled run on Monday 2026-12-28 succeeds and its summary lists every branch with
   a reason (the probe above; a run somebody dispatched does not count).

The [weekly upkeep](../docs/scheduled-runs.md#the-weekly-upkeep) needs no item: the daily runs report one that did not
begin or end. Its documents part archives this file through the probe.

# The assistant's alarms ring at fixed times

Branch: claude/project-thread-cq8grk
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24
Area: personal-mcp

The owner asked for this on 2026-12-24: each channel's alarms ring at the same few times every day, and what is done on which
day is decided by the tasks' own crons alone. Until now the alarms were worked out from the tasks, so some rang only on
Fridays, some once, and some only for missed runs.

## Done

- `channel_slots` keeps the fixed times of a channel (`worker/src/slots.ts`). `schedule_list` and `assistant_setup` show
  them, `schedule_slots_set` changes them. The code holds no channel and no time.
- With fixed times, `alarms` has one daily entry for each of them and nothing else, and `alarms_one_chat` has those of all
  channels together. A channel without them keeps the alarms it had.
- `schedule_set` keeps a time between two alarms as given and answers with the nearest one. `assistant_check` names such
  tasks.
- Unless someone set another time, a run whose task comes again by tomorrow can be made up until the day's last alarm, any
  other for 25 hours. Only the newest missed run is made up.
- The backup's schema number is 16. A row without the new mark, from an older backup or release, is read as it was meant.
- Two independent reviews were worked in; each finding has a test in `worker/test/slots.test.ts`.

What followed the release is in [its own file](2026-12-24-assistant-alarm-times.md).

## Going back

An empty list in `schedule_slots_set` gives a channel the alarms by its tasks' times again, without a release. Reverting
the commit is safe too: the older code reads neither the new table nor the new column.

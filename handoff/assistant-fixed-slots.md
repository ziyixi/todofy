# The assistant's alarms ring at fixed times

Branch: claude/project-thread-cq8grk
Status: in-progress
Updated: 2026-12-24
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
- A weekly task or one that comes once can be made up for 25 hours, a daily one until the day's last alarm, unless someone
  set another time. Only the newest missed run is made up.
- The backup's schema number is 16.

## To do

- `CI gate`, merge, Deploy.
- Set the starting times of the owner's three channels with `schedule_slots_set`, and read `assistant_setup` back.
- The assistant then sets its alarms again from `assistant_setup`, step 5, and stops the old ones.

## Going back

An empty list in `schedule_slots_set` gives a channel the alarms by its tasks' times again, without a release. Reverting
the commit is safe too: the older code reads neither the new table nor the new column.

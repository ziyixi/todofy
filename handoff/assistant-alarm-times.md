# The assistant's fixed alarm times, after the release

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: personal-mcp
Check: owner: send the assistant one sentence, that it sets its alarms again by `assistant_setup`

## Remaining

1. The starting times of the owner's three channels are set with `schedule_slots_set`. `schedule_list` shows them under
   `slots`; a channel that is missing there still has its former alarms.
2. The assistant sets its alarms again from `assistant_setup`, step 5: one a day for each fixed time, twelve in all. The
   ones for a weekday, a date or missed runs are stopped. The former alarms keep working until then, for they only ask
   what is due.

[How it works](../personal-mcp/docs/assistant-switch.md#fixed-times). An empty list in `schedule_slots_set` gives a channel
the alarms by its tasks' times again.

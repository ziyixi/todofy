# The assistant's older way to start scheduled runs

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: personal-mcp
Check: owner: none; an agent removes the older path once every scheduled task of the assistant runs by its own name

## Remaining

A scheduled task can start in two ways: by its own name (`schedule_next`, `schedule_finish`), which is what the assistant
is moved to one task at a time, and the older way, by a prompt that names the task (`schedule_start`, `schedule_sync`,
`owed` and the triggers; [records](../personal-mcp/docs/assistant-records.md)).

1. Wait until the [move to another assistant](../personal-mcp/docs/assistant-switch.md) has ended and every task of the
   assistant has run by `schedule_next`.
2. Then delete the older path with its tools, its words in the served instructions and its documents.

## After release

- `schedule_list` shows each task started in its time for two days.

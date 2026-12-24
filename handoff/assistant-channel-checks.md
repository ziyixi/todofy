# Verify the assistant's channel alarms

Branch: none
Status: follow-up
Updated: 2026-12-23
Area: personal-mcp
Check: owner: tell the assistant to set its alarms again from the latest assistant_setup

## Remaining

The alarms by channel are in use. [`assistant_setup`](../personal-mcp/docs/assistant-switch.md#alarms) now also asks for
alarms that only pick up missed runs (`make_up`). The assistant sets those from the new list, each in its channel with
its own prompt, and keeps the ones it has.

Use `schedule_list` and the actual messages from the next natural runs to confirm that tasks start in their channel
and that each message reaches its intended destination. Check that an alarm for missed runs stays quiet when nothing
was missed. Do not call `schedule_next` from a conversation to test this, as it starts work.

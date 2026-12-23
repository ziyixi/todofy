# Verify the assistant's channel alarms

Branch: none
Status: follow-up
Updated: 2026-12-23
Area: personal-mcp
Check: owner: use the latest setup to replace global alarms and verify message destinations on natural runs

## Remaining

After the alarm and assistant catalog releases, refresh the tool catalog and read
[`assistant_setup`](../personal-mcp/docs/assistant-switch.md#alarms). Have the assistant save the current skill and
set each alarm in its listed channel with its own prompt. Stop the old global alarms once the new alarms are ready.

Use `schedule_list` and the actual messages from the next natural runs to confirm that tasks start in their channel
and that each message reaches its intended destination. Check that a quiet channel stays quiet. Do not call
`schedule_next` from a conversation to test this, as it starts work.

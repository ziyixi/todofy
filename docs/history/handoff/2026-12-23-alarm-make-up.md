# Make up a missed run in its own channel

Branch: claude/project-thread-cq8grk
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: personal-mcp

## Done

- `alarms` holds one more alarm (`make_up`) for each task whose channel has no other alarm between 90 minutes after
  its time and the end of its `valid_minutes`. It rings two hours after the task's time, comes last in the list and is
  silent when nothing was missed. No task's time or rule changed. The alarms are worked out from the clock times and
  weekdays of each cron, so they are the same at every date and across a change of clocks, also for a yearly task.
- `alarms` is said to be the complete list, and `assistant_setup` to be read again for setting the alarms alone.
- `alarms_one_chat` holds the times for an assistant with a single conversation, beside the prompt without a channel.
- `schedule_next` refuses a channel no task is in with `unknown_channel`. A channel whose tasks are all stopped stays
  silent. A task without a channel gets no alarm by channel; `assistant_check` names it under `tasks_channel`.
- Four faults of the registry: a run that ended after the task's next time was recorded for that next run, also when
  the end was said twice; old runs were
  dropped only by `schedule_sync`, which an assistant on alarms never calls; Home's comparison date stood still for such
  an assistant; and the operations round could be tried and taken over without a stored text.

## Merge order

None. No database, protocol or configuration change.

## Evidence

`bazel test //personal-mcp:check` passed locally. The new tests use synthetic tasks only: the boundaries of the rule,
tasks at every kind of time, a missed morning passed by in one channel and made up in the other,
alarms that ring at the same moment, and an unknown channel.

## After release

The owner check in `handoff/assistant-channel-checks.md` is pending: the assistant sets its alarms again.

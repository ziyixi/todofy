# Hand a new assistant its tasks through alarms, and try each before it moves

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner (2026-12-22) moves the personal assistant to another product whose scheduler allows few tasks, starts none at
once and asks before writes. [Changing the assistant](../../../personal-mcp/docs/assistant-switch.md) is the design.

## Done

- `schedule_next` hands an alarm the task that is due or was missed, one by one, with its text; `schedule_set` changes
  the registry. A vendor's scheduler holds a few alarms with one fixed prompt, which `assistant_setup` works out.
- Before a switch each alarm hands out trials (`task_trials`, backup schema 13): the last assistant goes on doing the
  real runs, and `assistant_take_over` moves only the tasks whose trial was finished. `all` moves everything back.
- A task belongs to one assistant (`scheduled_tasks.assistant`), so a run is held back by its task and no longer by who
  is in charge of all of them.
- `schedule_finish` is on both operations connections.

## After merging

- The texts of the tasks are stored with `schedule_text_set`; a task without one cannot be tried.
- `ALARM_PROMPT` and the instructions are served; changing them needs a deploy and nothing at the vendor.
- Once the switch has held, the older path is removed: `schedule_start` for a prompt that names its task,
  `schedule_sync`, `owed` and the triggers.

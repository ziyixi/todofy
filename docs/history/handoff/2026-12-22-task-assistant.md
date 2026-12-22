# Which assistant runs a scheduled task

Branch: claude/project-thread-wnvrw3
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The schedule registry no longer assumes that one assistant runs every task, so the assistant can be changed later
without losing the registry (owner, 2026-12-22). [Assistant records](../../../personal-mcp/docs/assistant-records.md)
is the design.

## Done

- `scheduled_tasks.assistant`: a short code, null while it is not known. Written when a list is synced and at a task's
  first start; an owed run is handed only to a task of the same assistant, and null on either side stops nothing.
- Another assistant takes a task over by listing the same key with its own trigger; past runs and the rule stay.
- `schedule_list` also returns `assistant` and `evidence`, so a registration can be read back whole.
- Backup schema 11.

## After merging

The tool handlers still pass null: the code comes from the connection, never from the caller, and the change that reads
it there passes it to `start`, `startBy` and `sync`. It takes backup schema 12.

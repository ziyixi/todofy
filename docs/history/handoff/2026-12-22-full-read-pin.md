# Pin the full operations read that reports its end

Branch: claude/project-thread-wnvrw3
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The private component moves to the commit whose served instructions end the assistant's scheduled full read with
  `schedule_finish` ([the assistant's records](../../../personal-mcp/docs/assistant-records.md)). No public code changes.

## Merge order

After the registry is live, because the instructions name its tool. Then the private pull request, then this one.

## After release

- The next full read is `done` in `schedule_list`.

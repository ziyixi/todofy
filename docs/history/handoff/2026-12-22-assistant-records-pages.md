# The assistant's scheduled tasks and the agreements in Home

Branch: claude/project-thread-wnvrw3
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The two pages the owner approved on 2026-12-22 for what the assistant keeps in Personal MCP: 定时任务 (`/#/schedules`) and
约定 (`/#/agreements`), in the second row of 总览, and a small card on 总览 that leads to the first.
[Home's design](../../../dashboard/docs/design.md) §6.1 says what they show, [assistant
records](../../../personal-mcp/docs/assistant-records.md) where it comes from.

## Done

- `dashboard/web`: `SchedulesView`, `AgreementsView`, their detail windows and `ScheduleFigure`, over
  `GET /api/v1/schedulesView` and `agreementsView` (already in main). They only read: a task and an agreement change
  through the assistant.
- `packages/ui-shell`: two rows in the console's suite.
- `ui_check.json`: both pages and their synthetic answers.

## After merging

- The live pages show the eight registered tasks and five agreements; a task that never reported says so.
- The assistant's own tasks are wired once by the owner's messages in its channels; after a make-up run is seen, the three
  older catch-up tasks are turned off. Both are the assistant's settings, not commits.

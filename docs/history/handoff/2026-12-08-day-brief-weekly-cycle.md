# Day brief carries a private app's weekly cycle

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- `PrivateActionBridge.sync` accepts an optional `weekly_cycle` (codes only: `cycle`, `state`, `pipeline_state`,
  `reason`, `late`, `blocker_groups`, `updated_at`; free text and unknown fields are refused). The store keeps the newest per app in
  `private_weekly_cycles`; the backup schema is 4.
- `action_notice_get` returns `weekly_cycles`; `day_brief` passes them through under `action_notices`, and its
  `instructions` tell the morning brief to say in one line where the week stands (light reads skip it).
- Personal MCP connection docs describe the field.
- The private pin moves forward to the private app's change that sends the cycle from its control sync, in this same
  change, so Personal MCP accepts the field before the private release sends it.

## Evidence

- Personal MCP vitest for private actions and day brief (7 tests), the runtime backup suite (6 tests, table pin with
  the new table), tsc and eslint pass.

## Left

- Tracked in `handoff/weekly-cycle-acceptance.md`.

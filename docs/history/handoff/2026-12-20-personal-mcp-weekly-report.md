# Personal MCP periodic weekly reports and defer action

Branch: feat/personal-mcp-weekly-report
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Extended `ActionNoticeStore` (`personal-mcp/worker/src/private-actions.ts`) with a generic `private_weekly_reports` table (backup `SCHEMA_VERSION = 8`), `sync({ weekly_report })`, and `action_notice_confirm({ action: "confirm" | "defer" })`.
- Updated `day_brief` (`personal-mcp/worker/src/day-brief.ts`) to relay fresh `weekly_reports` (`published_at >= since`) or alerting reports in `full` mode, and wake `light` mode with `weekly_report_alert` only when `alerts` is non-empty.
- Updated `personal-mcp/docs/connection.md`, `personal-mcp/claude/skills/personal-cloud/SKILL.md`, and unit/runtime backup tests.

## Verification

- Local Bazel suite (`//personal-mcp:check`, `//handoff:check`).

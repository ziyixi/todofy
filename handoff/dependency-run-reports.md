# Dependency run reports in the morning brief

Branch: claude/project-thread-lethzq
Status: in-progress
Updated: 2026-12-11

## Done

- Personal MCP `run_report` tool (`personal-mcp/worker/src/run-reports.ts`): the scheduled dependency runs
  (`dependency_check` daily, `dependency_upgrade` on the 1st and 15th; docs/dependency-upgrades.md) leave one
  plain-language report per run and day; table `run_reports`, backup schema 7, newest 60 days per run.
- `day_brief` (full) relays the reports left since `since` as `run_reports` (at most four, newest first) with an
  instruction line: relay, never ask the owner to approve or merge. Light reads never carry them.
- Docs: personal-mcp/docs/connection.md "Scheduled run reports", docs/backup.md, Claude's skill copy.
- Local checks: tsc, eslint, prettier, 162 unit tests, runtime backup/gate/ops-gate tests (21) passed.

## Next

1. CI gate green, then squash-merge; main releases the Personal MCP.
2. After the release, a live `run_report` from the first scheduled dependency run answers `recorded: true` and the
   next morning's `day_brief({})` carries it under `run_reports`.

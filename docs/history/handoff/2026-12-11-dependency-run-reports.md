# Dependency run reports in the morning brief

Branch: claude/project-thread-lethzq
Status: merged
Archived: 2026-12-11

## Done

- Owner 2026-12-11: one weekly run instead of a daily check plus a twice-monthly pass; Renovate opens pull
  requests on Mondays only (security fixes at any time).

- Personal MCP `run_report` tool (`personal-mcp/worker/src/run-reports.ts`): the weekly dependency run
  (`dependency_upgrade`; docs/dependency-upgrades.md) leaves one plain-language report per run and day; table `run_reports`, backup schema 7, newest 60 days per run.
- `day_brief` (full) relays the reports left since `since` as `run_reports` (at most four, newest first) with an
  instruction line: relay, never ask the owner to approve or merge. Light reads never carry them.
- Docs: personal-mcp/docs/connection.md "Scheduled run reports", docs/backup.md, Claude's skill copy.
- Local checks: tsc, eslint, prettier, 162 unit tests, runtime backup/gate/ops-gate tests (21) passed.

## Next

- The first live report is part of the natural-run acceptance in
  [handoff/dependency-upgrades-acceptance.md](../../../handoff/dependency-upgrades-acceptance.md).

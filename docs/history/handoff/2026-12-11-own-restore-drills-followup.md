# Own restore drills: what was left after release

Branch: none
Status: merged
Archived: 2026-12-11

## Verified

- 2026-12-10: Personal MCP (`restore_drill_age_hours`), Storage (`drill_storage_age_hours`), Mailsort and Watch
  (`restore_drill_age_hours`) passed their first own drill in production; none raises `restore_drill_failed` or
  `restore_drill_stale`.
- 2026-12-11: Home's drill passed. Its first drill (2026-12-10) failed `backup_unsupported` (production's
  `canary_runs` has the unused `canary_id`, which new stores did not create; SCHEMA has it again since #433), and its
  retry failed the same way because the scratch object `restore-drill-own` kept the `canary_runs` it made without the
  column. #520 adds the column at every store's start (`migrateCanaryId`) and runs a failed drill again at the first
  tick of a new release; once #537 let Home release again, the drill ran after the 20:30Z tick and Home's
  `restore_drill_failed` (source `dashboard`) was gone at the 21:00Z tick.

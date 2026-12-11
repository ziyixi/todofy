# Own restore drills: what is left after release

Branch: none
Status: follow-up
Updated: 2026-12-11

## Verified

- 2026-12-10: Personal MCP (`restore_drill_age_hours`), Storage (`drill_storage_age_hours`), Mailsort and Watch
  (`restore_drill_age_hours`) passed their first own drill in production; none raises `restore_drill_failed` or
  `restore_drill_stale`.

## Remaining

- Home: its first drill (2026-12-10) failed `backup_unsupported` (production's `canary_runs` has the unused
  `canary_id`, which new stores did not create; SCHEMA has it again since #433). Its retry on 2026-12-11 failed the
  same way: the scratch object `restore-drill-own` kept the `canary_runs` it made on 2026-12-10, without the column,
  and CREATE TABLE IF NOT EXISTS adds none. `migrateCanaryId` adds it at every store's start, and a failed drill now
  runs again at the first tick of a new release. Check right after that release: the drill should pass within minutes
  and clear `restore_drill_failed` (source `dashboard`); Home's `restore_drill_age_hours` appears in its ops view.

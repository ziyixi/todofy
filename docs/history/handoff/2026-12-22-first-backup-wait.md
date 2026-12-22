# A new app's first backup, and Fleet's list of disks

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- **Storage's restore drills** (`storage/worker/src/drill.ts`): an app that has had no backup yet no longer reports
  `restore_drill_failed`. Its drill waits, looks again every day, and after 3 days (`FIRST_BACKUP_MS`, as
  `backup_stale`) Storage reports `restore_drill_stale` with `reason_no_backup`. An app whose drill has passed before
  and whose backups are gone still fails at once.
- Each drill result keeps `first_at`, the app's first drill, so an app added later has its own 35 days instead of the
  rest of Storage's. A result from before takes the time of its last drill.
- `restore_drill_stale` names its apps (`app_<app>`), as `restore_drill_failed` does. No new signal code.
- **Every copy keeps its own drill age.** Storage stopped writing `drill_<app>_age_hours` for all apps once more than 12
  were drilled, and the trace store made it 13. Home reads those ages as the proof that a drill runs, so 35 days later
  every such app would have been called unreported. The limit is 16 now, which with the other 16 counters is ops-v1's
  32, and a test holds the deployed list (`BACKUP_OBJECT_CALLERS`) to it.
- **Fleet's disk history** (`fleet/web/src/metrics.ts` `diskRoles`): the observer's own volume, a few kilobytes on a
  dataset of its own, is listed only while it is the fullest disk. It is still observed, and `disk_high` still counts it.

## Checked

Unit tests of both changes, with a new app that waits, is late, gets its backup, and an app that loses every backup.

## After the release

- Storage's item for the app without a backup recovers at the next Home check after Storage's release.
- Storage's status holds a `drill_<app>_age_hours` for every app whose drill has passed.
- Fleet's 「磁盘」 details list two partitions.

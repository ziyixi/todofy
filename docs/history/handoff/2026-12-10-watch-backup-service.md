# Watch's own backup on the shared backup service

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- Watch serves common.backup.v1's `BackupService` through a second transcoder beside WatchUiService (same paths,
  host and owner gate; the private API still refuses `restoreBackup`). `WatchUiService.RestoreBackup`, its messages
  and the three restore-only reasons are retired (`proto/retired.json`).
- `ServiceStatus` carries `backup` (common.backup.v1.BackupStatus) in place of `last_backup_time`, `last_backup`,
  `backup_failed` and `restore`: the same facts plus the second copy, which only the ops status showed before.
- A restore's evidence counts are `objects` (restored, present, missing, mismatched); the database tables are the
  kit's `TableCount`. Watch's web client, health view and docs read the new shape.

## Next

Carried by the next branch's own handoff:

- Mailsort: GetBackupRestore/StartBackupRestore (`/api/v2/backupRestore`) onto BackupService.
- Todofy (Python, weekly D1 export, no restore in the Worker): decide whether it serves BackupService.

## Merge order and checks

- After Home's backup service PR. Watch's Worker and UI release together.
- After release: `GET /api/v1/backupStatus` on Watch answers `state`; the health view shows the last backup as before.

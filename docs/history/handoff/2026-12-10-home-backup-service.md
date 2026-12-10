# Home's own backup on the shared backup service

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- Home serves common.backup.v1's `BackupService` through a second transcoder beside DashboardUiService (same paths,
  host and gates); `DashboardUiService.GetBackupStatus`/`RestoreBackup`, their messages, `SecondCopy`,
  `BackupVerification` and the three restore-only reasons are retired (`proto/retired.json`).
- The backup overview's `AppBackup` carries `backup` (common.backup.v1.BackupStatus) in place of `last_backup_at`,
  `second_copy` and `verification`: Home's own is its GetBackupStatus without the restore, an app's is read from its
  ops-v1 status as before (its job `state` left out).
- Wire JSON changes with it: `job` is `state` (`unconfigured`, `never`, `running`, `succeeded`, `failed`), times are
  `*_time` in the wire profile's form, `ok` is `succeeded`, empty values are left out. Home's web client, 备份 and the
  app pages read the new shape; `verify-due.ts` reads the overview's.

## Next

Carried by the next branch's own handoff:

- Watch: ServiceStatus's backup fields and RestoreBackup onto BackupService (evidence counts as `objects`).
- Mailsort: GetBackupRestore/StartBackupRestore (`/api/v2/backupRestore`) onto BackupService.
- Todofy (Python, weekly D1 export, no restore in the Worker): decide whether it serves BackupService.

## Merge order and checks

- After the shared service's own PR (Storage). Home's Worker and UI release together through the Private lane.
- After release: `GET /api/v1/backupStatus` on Home answers `state`; 备份 shows every card's copy and verification as
  before.

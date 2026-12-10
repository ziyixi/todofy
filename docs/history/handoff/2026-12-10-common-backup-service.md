# One backup service for every app

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- `proto/common/backup/v1`: `BackupService` (GetBackupStatus, RestoreBackup on `/api/v1/backupStatus`), the messages
  `BackupStatus`, `BackupRestore`, `BackupTableCount`, `BackupObjectCount`, `SecondCopy`, `BackupVerification`, and
  `ErrorReason`. A mixin each app serves beside its UI API (proto/README.md, HTTP API conventions), with wire types for
  Home's UI.
- `@ziyixi/backup-kit` `status.ts`: the wire views from the kit's records (`backupStatusView`, `restoreView`,
  `secondCopyView`, `verificationView`) and `RESTORE_REFUSALS`.
- Storage serves it through a second transcoder; its own GetBackupStatus, RestoreBackup, backup messages,
  `Overview.backup_status` and three restore-only reasons are retired (`proto/retired.json`); the overview carries
  `backup` (common.backup.v1.BackupStatus) and the console reads it. The JSON on the old paths is unchanged.

## Next

Carried by the next branch's own handoff:

- Home: its GetBackupStatus/RestoreBackup and backup messages onto BackupService (wire JSON changes: `job` is `state`,
  `*_at` strings are `*_time`, `ok` is `succeeded`), the web client and backup panels with it.
- Watch: ServiceStatus's backup fields and RestoreBackup onto BackupService (evidence counts as `objects`).
- Mailsort: GetBackupRestore/StartBackupRestore (`/api/v2/backupRestore`) onto BackupService.
- Todofy (Python, weekly D1 export, no restore in the Worker): decide whether it serves BackupService.

## Merge order and checks

- Proto, kit and Storage together: Storage releases; the kit change reaches every kit user's archive check.
- After release: `GET /api/v1/backupStatus` on Storage answers as before, and the console's 状态备份 row shows.

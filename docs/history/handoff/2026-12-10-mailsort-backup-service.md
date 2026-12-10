# Mailsort's own backup on the shared backup service

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- Mailsort serves common.backup.v1's `BackupService` through a second transcoder beside MailsortUiService. Its
  resource is `/api/v1/backupStatus`, outside the v2 prefix: `@ziyixi/worker-kit`'s front door gained `api.mixins`,
  paths checked and forwarded like the API ahead of the app's own routes, so the retired v1 API's 410 keeps every
  other `/api/v1` path.
- `MailsortUiService.GetBackupRestore`/`StartBackupRestore`, their requests and `mailsort/ui/v2/backup.proto` are
  retired, and so are the reasons `RESTORE_ACTIVE`, `RESTORE_TARGET_NOT_EMPTY` and `BACKUP_NOT_RESTORABLE`: every
  write during a restore answers common.backup.v1's `RESTORE_RUNNING`, a restore `STORE_NOT_EMPTY`,
  `BACKUP_NOT_FOUND` or `BACKUP_UNSUPPORTED`.
- RestoreBackup takes no request_id: repeating it while the restore runs (the same backup, or none) answers its
  progress; an empty `backup` restores the newest (latest.json). GetBackupStatus adds the job's state, the last
  backup and the second copy, which only Ops showed before.

## Next

- None for the shared service. Todofy keeps `todofy.ui.v1.BackupStatus`: its weekly D1 export restores offline
  (todofy/tools/backup_restore.py), so RestoreBackup would have nothing to run, and its page shows facts the shared
  message lacks (size, rows, next run); revisit if it gains a restore in its Worker. Newsletter's `BackupStatus` is
  its Notion replica's journal, not a backup of its own store.

## Merge order and checks

- After Watch's backup service PR. Mailsort's Worker releases alone (its UI never called the restore).
- After release: `GET /api/v1/backupStatus` on sort.ziyixi.science answers `state: "succeeded"` with the last backup
  and the second copy; another `/api/v1` path still answers 410 RELOAD_REQUIRED.

# Retention for backups an application keeps in its own namespace

Branch: claude/project-thread-enmvf4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Storage starts a cleanup plan that an application's own key creates (`.storage-cleanup/<id>.json`) when the owner
  switched cleanup on for that namespace in the console. It never switches it on itself, and a namespace under
  `BACKUP_ROLLING_RETENTION` keeps its own paths. The plan reaches only the folder its first root, the backup's pointer,
  lies in (`entry_outside_copy`); the checks, the trash, the 14 days and `restore_trash` are unchanged.
- The KV store's plan starts as before; both now share one method in `storage/worker/src/state.ts`.

## Left

- No application uses the new path yet: none creates such a plan and the switch is off, so this release removes nothing.
  The private application's part changes nothing until its plan has been reviewed; it is tracked in the private repository.

## Evidence

`//storage:check` and `//contracts/backup-retention-v1:check` pass locally, with a workerd test that creates plans with an
application key while the switch is off, on, outside the folder and in a namespace under rolling retention.

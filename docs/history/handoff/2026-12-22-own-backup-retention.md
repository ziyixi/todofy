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
- Private operations runs `restore-check` on the 3rd and the 18th instead of once a month: old backups leave only after a
  newer one is known to restore, so the time between checks sets how much waits. It holds the private release group while
  it runs, so it is no more often than that and starts at 01:41 PST. Home counts it overdue after 20 days.

## Left

- No application uses the new path yet. The private application's part lands with a later pin; its switch, first
  cleanup and size check are in the private handoff.

## Evidence

`//storage:check` and `//contracts/backup-retention-v1:check` pass locally, with a workerd test that creates plans with an
application key while the switch is off, on, outside the folder and in a namespace under rolling retention.

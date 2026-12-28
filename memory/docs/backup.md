# Backup and restore

What the owner told an assistant exists nowhere else. The layers are the shared ones
([backup-kit](../../packages/backup-kit/README.md), [backup-copy](../../packages/backup-copy/README.md)), set up in
`worker/src/backup.ts`. A single wrong change needs none of them: the page brings back any earlier revision.

## Daily backup

`MemoryState`'s Alarm writes every table into the private bucket `memory-backups` (binding `BACKUPS`) at 08:37 UTC (the
`memory-backup` job in `app.toml`, [docs/jobs.md](../../docs/jobs.md)). The newest 30 complete backups stay
([retention contract](../../contracts/backup-retention-v1/README.md)).

- Format `memory-backup-v1`: `backups/<job start>/tables/<table>/<n>.ndjson.gz`, the manifest last, then `latest.json`.
- Every memory, every revision, `memory_links`, `dream_runs`, `dream_changes`, `dream_asks`, and the use counts are in
  it; only the schema's version stays out. Restore verifies `memory_links` parity against `memories.related` and remains
  backward-compatible with schema v1 and v2 backups.
- An empty store writes no backup, so the newest one always holds real data.

A memory the owner deletes for good leaves the live store at once and the backups as they expire: after 30 days from the
bucket; from Dropbox once seven newer backups are there and a monthly drill has proved a newer one, after 14 more days
in Storage's trash ([rolling retention](../../docs/backup-second-copies.md#rolling-retention)).

## Second copy and drill

After each backup the Alarm copies it into the Dropbox namespace `memory-copies` through Storage's `BackupObjects` (binding
`BACKUP_COPIES`), which keeps at least the newest seven ([second copies](../../docs/backup-second-copies.md)). Storage
restores the newest copy every month into a scratch database and checks it
([restore drills](../../storage/docs/restore-drill.md)); `worker/test/runtime/memory.test.ts` restores one into the app's
real tables.

## Restore

The object restores itself. An empty one looks for the newest backup in its bucket, and on a new account first brings the
newest copy back from Dropbox; until then every call answers `RESTORE_RUNNING`. A restore that failed is tried again every
hour, and Home shows `maintenance_mode`.

On a new account every call waits like this for up to a week while Storage says that it has no Dropbox yet: an assistant
would believe an empty memory, and what it saves would stand in the backup's way. A Storage that does not answer at all
keeps the memory closed for an hour, and a copy that comes later is still restored while the memory is empty. What was
saved first stays: Home shows `maintenance_mode` with `store_not_empty`, and the status names the older backup under
`restore`. The call below with that name puts it in place, after a backup of what was saved
([backup-kit](../../packages/backup-kit/README.md#a-store-that-restores-itself-storehost)).

The call also takes another backup than the newest, before the object has data:

```sh
cloudflared access login https://memory.ziyixi.science
cloudflared access curl https://memory.ziyixi.science/api/v1/backupStatus:restoreBackup -X POST \
  -H 'origin: https://memory.ziyixi.science' -H 'x-csrf-token: 1' -H 'content-type: application/json' --data '{"backup":""}'
cloudflared access curl https://memory.ziyixi.science/api/v1/backupStatus
```

# Backup and restore

What each program may do exists nowhere else. The layers are the shared ones
([backup-kit](../../packages/backup-kit/README.md), [backup-copy](../../packages/backup-copy/README.md)), set up in
`worker/src/backup.ts`.

## Daily backup

`ApiState`'s Alarm writes the programs into the private bucket `api-backups` (binding `BACKUPS`) at 07:19 UTC (the
`api-backup` job in `app.toml`, [docs/jobs.md](../../docs/jobs.md)). The newest 30 complete backups stay
([retention contract](../../contracts/backup-retention-v1/README.md)).

- Format `api-backup-v1`: `backups/<job start>/tables/<table>/<n>.ndjson.gz`, the manifest last, then `latest.json`.
- The keys' digests are in it, never a key. The calls and the kept answers are not.

## Second copy and drill

After each backup the Alarm copies it into the Dropbox namespace `api-copies` through Storage's `BackupObjects` (binding
`BACKUP_COPIES`), which keeps the newest seven and the one a restore drill proved
([second copies](../../docs/backup-second-copies.md)). Storage restores the newest copy every month into a scratch
database and checks it
([restore drills](../../storage/docs/restore-drill.md)); `worker/test/runtime/owner.test.ts` restores one into the app's
real tables.

## Restore

The object restores itself. An empty one looks for the newest backup in its bucket, and on a new account first brings the
newest copy back from Dropbox; until then every call answers `RESTORE_RUNNING`. A restore that failed is tried again every
hour, and Home shows `maintenance_mode`.

**Every program comes back stopped**, because a key that was taken back after the backup would otherwise open again. The
owner starts the ones that are still wanted, on the page; their keys then work as before.

On a new account whose Storage has no Dropbox connection yet the app opens empty after an hour, and the copy is restored
whenever it comes, as long as no program was made. What was added first stays: Home shows
`maintenance_mode` with `store_not_empty`, and the status names the older backup under `restore`. The call below with that
name puts it in place, after a backup of what was added
([backup-kit](../../packages/backup-kit/README.md#a-store-that-restores-itself-storehost)).

The call also takes another backup than the newest, before the object has data:

```sh
cloudflared access login https://api.ziyixi.science
cloudflared access curl https://api.ziyixi.science/api/v1/backupStatus:restoreBackup -X POST \
  -H 'origin: https://api.ziyixi.science' -H 'x-csrf-token: 1' -H 'content-type: application/json' --data '{"backup":""}'
cloudflared access curl https://api.ziyixi.science/api/v1/backupStatus
```

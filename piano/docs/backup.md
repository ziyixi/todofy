# Backup and restore

What was written on a score and how long it was practised exist nowhere else but on the devices, and a score may be gone
from the device it came from. The backup holds both. The layers are the shared ones
([backup-kit](../../packages/backup-kit/README.md), [backup-copy](../../packages/backup-copy/README.md)), set up in
`worker/src/backup.ts`.

## Daily backup

`PianoState`'s Alarm writes every table into the private bucket `piano-backups` (binding `BACKUPS`) at 08:11 UTC (the
`piano-backup` job in `app.toml`, [docs/jobs.md](../../docs/jobs.md)). The
newest 30 complete backups stay ([retention contract](../../contracts/backup-retention-v1/README.md)).

- Format `piano-backup-v1`: `backups/<job start>/tables/<table>/<n>.ndjson.gz`, the manifest last, then `latest.json`.
- The owner's files are in the same bucket, once each, under `evidence/scores/<piece>/<part>`. The manifest names those of
  every piece that is READY, with size and SHA-256; one that is still on its way is sent again by its page.
- Two rows of `meta` stay out, the schema's version and the store's name: a new object has its own.
- A new table is backed up without a change here; it needs a primary key. A change of a table raises `SCHEMA_VERSION` in
  `worker/src/store.ts`.

## Second copy

After each backup the Alarm copies it into the Dropbox namespace `piano-copies` through Storage's `BackupObjects` (binding
`BACKUP_COPIES`), the owner's files once each. Storage keeps the newest seven backups, the one a restore
drill proved, and the files they name
([second copies](../../docs/backup-second-copies.md)).

## Drill

Storage restores the newest copy every month into a scratch database and checks every part, row count and file
([restore drills](../../storage/docs/restore-drill.md)). A failure is a warning on Storage's tile.
`worker/test/runtime/backup.test.ts` restores a backup into the app's real tables.

## Restore

The object restores itself. An empty one looks for the newest backup in its bucket, and on a new account first brings the
newest copy back from Dropbox; until then every call answers `RESTORE_RUNNING`. A restore that failed is tried again every
hour, and Home shows `maintenance_mode`. The store then has another name (`Shelf.uid`), by which the devices know that they
have to send what they hold and the backup may not ([design.md](design.md) "How devices stay the same").

On a new account every call waits like this for up to a week while Storage says that it has no Dropbox yet: a device would
send what it holds, and the backup would find the store in use. A Storage that does not answer at all keeps the shelf
closed for an hour, and a copy that comes later is still restored while the shelf is empty. What was added first stays: Home shows
`maintenance_mode` with `store_not_empty`, and the status names the older backup under `restore`. The call below with that
name puts it in place, after a backup of what was added
([backup-kit](../../packages/backup-kit/README.md#a-store-that-restores-itself-storehost)).

The call also takes another backup than the newest, before the object has data:

```sh
cloudflared access login https://piano.ziyixi.science
cloudflared access curl https://piano.ziyixi.science/api/v1/backupStatus:restoreBackup -X POST \
  -H 'origin: https://piano.ziyixi.science' -H 'x-csrf-token: 1' -H 'content-type: application/json' --data '{"backup":""}'
cloudflared access curl https://piano.ziyixi.science/api/v1/backupStatus
```

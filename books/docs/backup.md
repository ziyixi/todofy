# Backup and restore

Marks, notes, places and the shelf's order exist nowhere else, and a PDF may be gone from the device it came from. The
backup holds both; the converted books are in none, because the converter makes them again. The layers are the shared ones
([backup-kit](../../packages/backup-kit/README.md), [backup-copy](../../packages/backup-copy/README.md)), set up in
`worker/src/backup.ts`.

## Daily backup

`BooksState`'s Alarm writes every table but `jobs` and `passages` into the private bucket `books-backups` (binding
`BACKUPS`) at 07:29 UTC (the `books-backup` job in `app.toml`, [docs/jobs.md](../../docs/jobs.md)). The newest 30 complete backups stay
([retention contract](../../contracts/backup-retention-v1/README.md)).

- Format `books-backup-v1`: `backups/<job start>/tables/<table>/<n>.ndjson.gz`, the manifest last, then `latest.json`.
- The owner's files are in the same bucket, once each, under `evidence/originals/<book>/<part>`. The manifest names those
  of every book that is whole, with size and SHA-256.
- A new table is backed up without a change here; it needs a primary key. A change of a table raises `SCHEMA_VERSION` in
  `worker/src/store.ts`.

## Second copy

After each backup the Alarm copies it into the Dropbox namespace `books-copies` through Storage's `BackupObjects` (binding
`BACKUP_COPIES`), the owner's files once each. Storage keeps the newest seven backups, the one a restore
drill proved, and the files they name
([second copies](../../docs/backup-second-copies.md)).

## Drill

Storage restores the newest copy every month into a scratch database and checks every part, row count and file
([restore drills](../../storage/docs/restore-drill.md)). A failure is a warning on Storage's tile.
`worker/test/runtime/backup.test.ts` restores a backup into the app's real tables. Its synthetic clock advances one
minute after filling the empty shelf so that the requested backup has its own minute even at 07:29 UTC.
The fault tests fill at noon UTC. After advancing one day, the two retries still belong to the same daily job.

## Restore

The object restores itself. An empty one looks for the newest backup in its bucket, and on a new account first brings the
newest copy back from Dropbox; until then every call answers `RESTORE_RUNNING`. After a restore every book goes back to the
converter, and opens as soon as its text is there again. Its revisions go on a hundred higher, so that no device takes a
newer conversion for one it kept from before. A file that was on its way is sent again from its first part. A restore that
failed is tried again every hour, and Home shows `maintenance_mode`.

On a new account whose Storage has no Dropbox connection yet the shelf opens empty after an hour, and the copy is restored
whenever it comes, as long as nothing was added. What was added first stays: Home shows
`maintenance_mode` with `store_not_empty`, and the status names the older backup under `restore`. The call below with that
name puts it in place, after a backup of what was added
([backup-kit](../../packages/backup-kit/README.md#a-store-that-restores-itself-storehost)).

The call also takes another backup than the newest, before the object has data:

```sh
cloudflared access login https://books.ziyixi.science
cloudflared access curl https://books.ziyixi.science/api/v1/backupStatus:restoreBackup -X POST \
  -H 'origin: https://books.ziyixi.science' -H 'x-csrf-token: 1' -H 'content-type: application/json' --data '{"backup":""}'
cloudflared access curl https://books.ziyixi.science/api/v1/backupStatus
```

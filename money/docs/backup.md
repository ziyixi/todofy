# Backup and restore

The assistant can hand the recent days over again, but the years before them come from an export file the owner has to
make by hand. So the ledger has the apps' usual three layers, all shared code
([backup-kit](../../packages/backup-kit/README.md), [backup-copy](../../packages/backup-copy/README.md)) set up in
`worker/src/backup.ts`.

## Daily backup

`MoneyState`'s Alarm writes every table into the private bucket `money-backups` (binding `BACKUPS`) at 06:43 UTC
(its `[[jobs]]` row in `app.toml`; [docs/jobs.md](../../docs/jobs.md)), and at once in an object that never ran it. The
newest 30 complete backups stay
([retention contract](../../contracts/backup-retention-v1/README.md)).

- Format `money-backup-v1`: `backups/<job start>/tables/<table>/<n>.ndjson.gz`, the manifest last, then `latest.json`.
- Left out: the `requests` table (import request IDs, answered again for a day only), temporary balance import staging
  tables (`balance_import_sessions`, `balance_import_staging`), and two `meta` rows, the schema version and the last
  refusal.
- A new table is backed up without a change here; it needs a primary key. A change of a table raises `SCHEMA_VERSION`
  in `worker/src/store.ts` (`SCHEMA_VERSION = 5`; backups created under v1, v2, v3, and v4 restore cleanly into v5).
- An empty store writes no backup, so the newest one always holds real data.

## Second copy

After each backup the Alarm copies it into the Dropbox namespace `money-copies` through Storage's `BackupObjects`
(binding `BACKUP_COPIES`), and Storage keeps the newest seven and the one a restore drill proved
([second copies](../../docs/backup-second-copies.md)). On a new account the object first looks there for a copy its own
bucket lacks and puts the newest one back.

## Drill

Storage restores the newest copy every month into a scratch database and checks every part and row count
([restore drills](../../storage/docs/restore-drill.md)). A failure is a warning on Storage's tile.
`worker/test/runtime/backup.test.ts` restores a backup into the app's real tables.

## Restore

The object restores itself. An empty one looks for the newest backup in its bucket, and on a new account first brings the
newest copy back from Dropbox; until then hand-overs are refused as `unavailable` and the owner API answers
`RESTORE_RUNNING`. A restore that failed is tried again every hour, and Home shows `maintenance_mode`. Afterwards the next
daily hand-over brings the days since the backup, and its answer names any gap.

On a new account whose Storage has no Dropbox connection yet the page opens empty after an hour, and the copy is restored
whenever it comes, as long as nothing was imported. Hand-overs wait for it up to a week, because the first one would make
the new ledger one with data. What was added first stays: Home shows `maintenance_mode` with `store_not_empty`, and the
status names the older backup under `restore`. The call below with that name puts it in place, after a backup of what was
added ([backup-kit](../../packages/backup-kit/README.md#a-store-that-restores-itself-storehost)).

The call also takes another backup than the newest, before the object has data:

```sh
cloudflared access login https://money.ziyixi.science
cloudflared access curl https://money.ziyixi.science/api/v1/backupStatus:restoreBackup -X POST \
  -H 'origin: https://money.ziyixi.science' -H 'x-csrf-token: 1' -H 'content-type: application/json' --data '{"backup":""}'
cloudflared access curl https://money.ziyixi.science/api/v1/backupStatus
```

The status shows the parts loaded and, at the end, each table's rows against the manifest.

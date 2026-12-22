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
- Left out: the `requests` table (import request IDs, answered again for a day only) and two `meta` rows, the schema
  version and the last refusal.
- A new table is backed up without a change here; it needs a primary key. A change of a table raises `SCHEMA_VERSION`
  in `worker/src/store.ts`.
- An empty store writes no backup, so the newest one always holds real data.

## Second copy

After each backup the Alarm copies it into the Dropbox namespace `money-copies` through Storage's `BackupObjects`
(binding `BACKUP_COPIES`), and Storage keeps the newest seven
([second copies](../../docs/backup-second-copies.md)). On a new account the object first looks there for a copy its own
bucket lacks and puts the newest one back.

## Drill

Storage restores the newest copy every month into a scratch database and checks every part and row count
([restore drills](../../storage/docs/restore-drill.md)). A failure is a warning on Storage's tile.
`worker/test/runtime/backup.test.ts` restores a backup into the app's real tables.

## Restore

A restore fills only an empty store: a new object, before any hand-over or import. Until it is done, hand-overs are
refused as `unavailable` and the owner API answers `RESTORE_RUNNING`.

```sh
cloudflared access login https://money.ziyixi.science
cloudflared access curl https://money.ziyixi.science/api/v1/backupStatus:restoreBackup -X POST \
  -H 'origin: https://money.ziyixi.science' -H 'x-csrf-token: 1' -H 'content-type: application/json' --data '{"backup":""}'
cloudflared access curl https://money.ziyixi.science/api/v1/backupStatus
```

An empty `backup` takes the newest one; `backups/<job start>/` names another. The status shows the parts loaded and, at
the end, each table's rows against the manifest. A step that fails three times ends the restore as failed; the same call
resumes it. Afterwards the next daily hand-over brings the days since the backup, and its answer names any gap.

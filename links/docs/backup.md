# Backup and restore

The D1 database `links` holds short links, kept revisions and the last day's request IDs. Time Travel covers the
previous 30 days on Workers Paid. The daily backup goes to the private R2 bucket `links-backups`, then to Dropbox
through Storage. An empty database restores itself from the newest complete backup.

## What the daily backup holds

Every table of `migrations/`, every row and every column (`worker/src/backup.ts`):

| Table | What it is |
| --- | --- |
| `links` | every link, deleted ones too until they are purged (key, target, path mode, visibility, description, tags, expiry, times, current revision, etag) |
| `link_revisions` | the content of each kept revision, the last 20 per link (undo and rollback) |
| `request_log` | the first answer of each mutation sent with a request ID, kept for a day (a repeat gets the same answer) |

Nothing is left out. wrangler's own `d1_migrations` is not copied: the manifest names the newest applied migration,
and the release applies the migrations before the Worker starts. The app keeps no click or visit data (a redirect writes nothing,
[design](design.md) §1), so there is none to copy. `test/runtime/backup.test.ts` fails when a migration adds a table
or a column that `BACKUP_TABLES` does not name.

### Schedule and steps

The Alarm of one SQLite Durable Object, `LinksBackup` (binding `BACKUP_ALARM`, one object `backup-v1`,
`worker/src/backup-object.ts`), runs the shared daily job of
[`@ziyixi/backup-kit`](../../packages/backup-kit/README.md) (`d1StoreHost` and `d1Backup`), the plugin `backup`; there is no cron
trigger. `worker/src/backup.ts` says what is the app's own: the format, the tables and the change mark. When it runs is
its `[[jobs]]` row in `app.toml` ([docs/jobs.md](../../docs/jobs.md)): daily at 05:25 UTC with catch-up for
a missed day. A new object starts the first backup as soon as its database has data. The object keeps the job's record (its key `job:links-backup`), the backup's state
(`backup`), the second copy's and the run ledger of manual backups (below), nothing of the links.

Every Alarm sets the next one, so once armed the backup depends on no other app. `arm()` sets the first one and brings
back a lost one: Home's tick calls it through `Ops.status()`, and so does the owner's first request under `/_/` in each
isolate; a short link never does. It needs no secret, credential or binding to another app; "Infra apply" created the
bucket (`infra/storage.tf`).

Each step reads up to 4 MiB of rows, in pages of at most 1,000 rows and half a MiB, and the next one follows a second
later, so a backup of the app at its caps (1,000 links with 20 kept revisions each and every field at its longest, some
70-80 MB of rows) takes under a minute. The first step also reads the newest applied migration and the change mark (each
table's row count and the newest `links.update_time`). The last step checks the stored parts' sizes and SHA-256
metadata, reads the change mark again, writes `manifest.json` and `latest.json`, then cleans up. A table's cursor (the last key stored) moves only after its part is stored, so a failed
step reads the same pages again and overwrites the same keys, a minute later. Three failed steps in a row fail the
try; the next one starts over an hour later, until the next day's backup takes its place.

### Layout

```
backups/<job start>/<table>/<n>.ndjson.gz   one gzip part per table and step: one JSON array per row, in the
                                            manifest's column order, rows in key order
backups/<job start>/manifest.json           written last: a prefix without it is incomplete
latest.json                                 {"key": "backups/<job start>/"}, after the manifest
```

`<job start>` is the UTC second the job started, e.g. `backups/2026-10-28T052500Z/`. The manifest (format
`links-backup-v1`) has a `links` section: `schema_version` (the newest applied migration), `change_mark` (`start`
and `end`) and each table with its `columns`, `key`, `rows`, `bytes` and every part's key, row count, size and
SHA-256. Each part also carries its SHA-256 as R2 custom metadata, and a manual backup's manifest the custom metadata
`trigger: manual`. The restore reads both kinds alike.

### Retention

After each new backup the newest 30 complete scheduled ones and the newest manual one are kept, and older complete
ones and every incomplete prefix older than the new one are deleted: a manual backup never takes one of the 30
places. A job never rewrites another backup and never deletes a prefix newer than its own; its last step, tried again
after a failure, may write its own manifest once more. One listing of `backups/` (1,000 objects a page, at most 10 pages)
finds every backup, its manifest and, in the manifest's custom metadata, whether it is a manual one. Retention is in the
code, not an R2 lifecycle rule: a stopped job never ages out the last good copies.

### A manual backup (`backup_now`)

Home can ask for a backup now through the `Ops` entrypoint: the ops.catalog.v1 operation `backup_now` (T1, no target,
no until; `worker/src/ops-catalog.ts`, [ops-v1 implementation notes](../../contracts/ops-v1/IMPLEMENTATION.md#3i-links)).
`runOp` records the run in `LinksBackup`'s own SQLite (`op_runs`, [`@ziyixi/ops-kit`](../../packages/ops-kit/README.md)'s
ledger: a started run kept 30 days, a refused one a day, at most 1,000 of each), idempotent per `run_id`, and starts the
job at once. It is the daily job's own steps: redirects and owner edits go on, nothing pauses. A manual job leaves the
daily start and a failed job's retries where they were; it ends like a scheduled one (a success clears `backup_failed`
and `backup_stale`, a failure raises `backup_failed`), and the step that stores its end records the run `succeeded`
(counters `rows`, `parts` and `bytes`) or `failed` with it. `getOpRun` reads the ledger alone.

It starts at most once per UTC day (a failed run counts) and is refused without the bucket (`backup_unconfigured`),
after a run this UTC day (`daily_cap`), while a job runs (`busy`) and when a complete backup finished less than 20 hours
ago (`recent_backup`: under the day between two scheduled jobs, so a day whose job failed can always be backed up by
hand). While the database is empty or still restoring, `backup_now` returns `store_empty`. The job resumes when
the database has rows and the restore marker is gone.

### What Home shows

The 短链接 tile is the app's Ops answer (`worker/src/ops.ts`, contracts/ops-v1): `backup_age_seconds` and
`last_backup_at` once a backup is complete, `backup_stale` (critical: no complete backup for 3 days, or 3 days after
the first step while there is none) and `backup_failed` (warning: the last job that ended failed, or the backup's object
did not answer; a later job, manual, retry or daily, keeps it while it runs, until a complete backup).
Its `capabilities` name `op_catalog`: the same entrypoint runs `backup_now` (above). Beside it Home probes
`/robots.txt` anonymously, so a broken Custom Domain or route shows on the same tile.

Owner edits continue while a job runs, so the copy is a fuzzy snapshot: an edit made meanwhile may or may not be in
it. The manifest's two change marks record this. Home shows maintenance while restoration blocks access. The
bucket holds private links and must stay private.

### Second copy

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`links`, `links-copies`; `@ziyixi/backup-kit`'s `backupHost` with the shared `@ziyixi/backup-copy`), so a loss of the account's R2
leaves a copy elsewhere ([second copies](../../docs/backup-second-copies.md)):

- After a backup completes, scheduled or manual, the LinksBackup object's Alarm copies it a bounded step at a time,
  after the backup's own step and never while a job runs: its parts table by table and the manifest last, each under its
  key in `links-backups`, never overwriting one. Steps, retries and failure codes are the package's
  ([Copying](../../packages/backup-copy/README.md#copying)).
- The 短链接 tile reports `second_copy_at_ms` and `second_copy_backup_at_ms` once a copy completed, and the warnings
  `second_copy_failed` (its code counted), `second_copy_missing` (files of the newest copy are gone or changed) and
  `second_copy_stale` (no copy of a backup from the last three days). Without the binding nothing is copied or reported.
  Its state is the object's key `second_copy`, beside the backup's: never in D1 or the bucket.
- Storage restores the newest copy into a scratch database every month and checks it against its manifest
  ([restore drills](../../storage/docs/restore-drill.md)).
- **New account.** Before its first copy the object checks the namespace (the package's
  [pull-back](../../packages/backup-copy/README.md#pull-back), state key `second_copy_pull`, kept out of backups
  like the copy's): when the bucket lacks the newest complete copy, as a new account's empty bucket does, it puts
  that copy back under the same keys, the manifest last, and points `latest.json` at it when the bucket has
  none, so the restore below finds it. The object retries while Storage is restoring or waiting for a Dropbox
  connection. `second_copy_failed` names what it waits for. On an account that has its bucket the check is one listing and ends
  `present`. Storage's [rolling retention](../../docs/backup-second-copies.md#rolling-retention) keeps the newest seven copies and the newest one a drill proved, and retires older ones into the namespace's trash for 14 days.

## Recent mistake: Time Travel (within 30 days)

From `links/worker`, find the time just before the mistake and restore the database in place (the owner's decision;
it rewinds every link to that time):

```sh
npx wrangler d1 time-travel info DB --config ../wrangler.toml
npx wrangler d1 time-travel restore DB --timestamp <RFC 3339 time> --config ../wrangler.toml
```

## Full restore into a new database

The first owner or program API request, or Home's first status check, asks `LinksBackup` to examine the empty
database. Its Alarm drives [`d1StoreHost`](../../packages/backup-kit/README.md#a-d1-database-that-restores-itself).
A fresh account needs Dropbox connected in Storage so the second copy can return to the bucket.

- After the usual authentication and permission checks, owner and program calls return HTTP 503 with
  `RESTORE_RUNNING` until the database is ready. A public redirect still performs its usual read. An absent
  key returns 404.
- If Storage confirms it holds no copy and the bucket has none, the database opens for its first write.
  An explicit reply that Storage is restoring or lacks a Dropbox connection keeps the database closed.
  After an hour of silence the app permits writes but keeps looking for a copy while the database remains empty.
- The restore reads `latest.json` and checks the manifest, migration, table layout and part keys. It starts a
  transaction that checks every table is empty and records the backup prefix in `restore_running`.
  A concurrent write aborts that transaction. A database with any link, revision or request record is left alone.
- Each part is checked against its SHA-256 and row count. The loader compares each row with its original JSON in D1.
  Progress survives a restart. A failed step retries after a minute and, after three consecutive failures, hourly.
  The marker stays in place until the restore succeeds.
- Once counts match, `LINKS_RESTORE` removes revisions newer than their link or without a link. These can come
  from a concurrent edit after the job read the links table. Removing them leaves the next revision number free.
  The same transaction drops the marker.

### Replacing a damaged database that still contains rows

1. Pause edits and keep the original database. A database with rows will not trigger automatic restoration.
2. Confirm the owner has chosen replacement and check that the latest backup is the intended recovery point.
3. Follow the [recovery procedure](../../docs/rebuild.md) for the new empty database. Review any binding identity
   change and reconcile the declared infrastructure.
4. Keep the old database available until the replacement is verified. Do not copy rows into the new one by hand.
5. Use the approved [release process](../../docs/ci-cd.md#production-ordering-and-recovery) for the Worker and its
   migrations. A stateful binding change requires explicit handling before release. Once maintenance clears, confirm
   the launcher lists live and deleted links, inspect revision history and test a public redirect.

## What a restore does not bring back

- Edits made after a row was backed up. Time Travel covers the previous 30 days while the old database exists.
  The launcher's JSON Lines export contains live links but lacks the full revision history.
- The first write after the one-day request replay window removes expired request IDs. A later repeat applies anew.
- The object's own job state and manual run ledger live outside D1. In a new account the next backup starts once
  recovery has finished and `getOpRun` answers `not_found` for an older run.
- The Worker, its secrets, the Custom Domain and Access are recreated by infrastructure and
  [Deploy](../../docs/ci-cd.md#production-ordering-and-recovery).

## Rehearse locally

`bazel test //links:check` runs the Worker with local D1 and R2, compares restored rows, exercises both API
entrypoints and checks the first writes after restoration. It also covers R2 and Storage failures and an interrupted
copy. The [rebuild drill](../../tools/rebuild-drill/README.md) uses a fresh account and a synthetic Dropbox,
including an early write before the owner connects Dropbox. Run it with `bazel test //tools/rebuild-drill:drill`.

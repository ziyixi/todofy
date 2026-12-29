# Backup and restore

StorageState (object `storage-v1`) holds Storage's own state in SQLite: the application keys' hashes and metadata, the
settings, the request counters and recent failures, the newest object scan, the quota, each namespace's tier and byte
total, and the operation runs Home started. It backs itself up every day into its own private R2 bucket
`storage-backups` (binding `STORAGE_BACKUPS`), and a restore loads a backup into a new, empty StorageState from inside
the object. Format and rules are Personal MCP's ([its backup](../../personal-mcp/docs/backup.md)); the job itself
is `sqlBackup` of the apps' shared [`packages/backup-kit`](../../packages/backup-kit/README.md), and
`worker/src/backup.ts` holds what is Storage's (format, filtered rows, schedule). File data lives in Dropbox and is not
part of this backup.

## What the daily backup holds

StorageState's Alarm runs the backup (`worker/src/backup.ts`) daily at 06:13 UTC (its `[[jobs]]` row in
`app.toml`; [docs/jobs.md](../../docs/jobs.md)), and at once in an object that never ran it and after a restore. The
same Alarm runs every other job of `worker/src/schedule.ts`: a restore, the object scan, the retention plans and a
manifest cleanup's steps, the second copies of the VPS's backups, and the monthly
[restore drills](restore-drill.md). Every invocation runs only the job due first and arms the Alarm for the next, so a
backup step never adds its R2 calls to a scan run's subrequests and none starves another. A lost Alarm comes back with
the object's next request, and one set later than a job already due is moved up. There is no cron, no secret and no
binding to another app; "Infra apply" creates the bucket (`infra/storage.tf`).

- **Every table, but no secret.** `cleanup_batches`, `cleanup_entries`, `clients`, `metadata`, `namespace_days`, `namespaces`,
  `op_runs`, `recent_failures`, `usage_daily` and `write_days`, in primary-key order. A table added later is backed up without a change to the
  backup; it needs a primary key.
  `EXCLUDED_TABLES` in `backup.ts` names a table a backup must leave out (none today), and `SECRET_METADATA_KEYS` the
  metadata rows it leaves out: the Dropbox connection with its refresh token, a pending authorization and the
  cursor-signing key. Left out as well: SQLite's own tables and Cloudflare's `_cf_*` tables, among them the KV, which
  holds only the Alarm jobs' own state, the times of the VPS and code backups, and the count of refused keys. The
  Alarm is not data: a restored store sets its own.
- **Layout.** Each job writes under its own prefix, named after the second it started:
  `backups/<job start>/tables/<table>/<n>.ndjson.gz` (one JSON array of the row's columns per line; a blob as
  `{"blob": "<base64>"}`), then `backups/<job start>/manifest.json` (format `storage-backup-v1`: the schema version,
  each table's CREATE statement, columns and primary key, each part's rows, bytes and SHA-256, and what was left out),
  then `latest.json`, which names the new backup. A prefix without a manifest is incomplete.
- **Keyed by primary key, not rowid.** Personal MCP's and Home's parts carry each row's rowid; Storage's `usage_daily`
  is a WITHOUT ROWID table, and a restored metadata row must never take the rowid of the new object's own key. So each
  part holds the next rows by primary key, and a restore reads them back by the same key.
- **Bounded steps.** One step per Alarm, a second apart. Each step reads the tables, fewest rows first, up to 4 MiB of
  rows, without awaiting in between, and then stores one part per table it read. Storage's tables fit one step, so a
  backup is one consistent snapshot; a larger store reads the next rows of its biggest tables, as they are then, in
  later steps. A cursor moves only after its part is stored, so a failed step repeats from there. Three failed steps in
  a row fail the try; the next one starts over an hour later, until the next day's backup takes its place.
- **Retention in code.** After each new backup the newest 30 complete backups stay, and the one Storage's own newest
  passed [drill](restore-drill.md#storages-own-backup) proved; older ones, and every incomplete prefix older than the new
  one, are deleted, with one listing and a few deletes. A store without rows (a new object
  waiting for its restore, which holds only its own cursor-signing key and perhaps rows that are no data,
  [below](#restore)) writes no backup, so `latest.json` keeps naming real data. There is no R2 lifecycle rule.
- **Ops.** Storage's Ops entrypoint reports `backup_stale` (no complete backup for 3 days, counted from the
  first job while there is none) and `backup_failed` (the last job failed), with `backup_age_seconds` and the
  last backup's time. `GET /api/v1/backupStatus` (GetBackupStatus of the shared `common.backup.v1.BackupService`, which
  every app with its own backup serves on its host) answers the job, the last complete backup and the last restore; the
  overview carries the same status as `backup`, and the console shows the job beside the Dropbox connection.

These backups hold key hashes, labels, namespaces, counts and times: no file content, no provider token. The bucket also
holds the [second copies](vps-backup.md#the-second-copy) of the VPS's backups (`vps-copies/`) and, for a short while
still, those of a removed service (`kv-copies/`). The owner let these go: the temporary job in
`worker/src/retired-copy.ts` counts them and their namespace folder in Dropbox, reports both as the Ops counters
`retired_*`, and deletes both places, never more than was counted before. Both are private data. Keep the bucket private
and keep downloads outside the repository.

## Automatic recovery from the second copy

Storage writes its own second copy to the internal `storage-copies` namespace in Dropbox. It uses the usual
write queue, creation checks, [drill](restore-drill.md#storages-own-backup) and
[rolling retention](../README.md#rolling-retention), including the drill pin, trash and grace period.
The namespace has no service binding or application key. The primary R2 backup stays unchanged.

The copy source (`worker/src/copy-source.ts`) checks the manifest against the current schema, part paths,
byte counts, digests and gzip row counts. Client IDs continue to link past usage and failures to namespaces.
Every exported client is inactive. The only metadata in a copy is the quota limit, its reconciliation time
and the failure counter. Historical counts, tiers and trash entries are preserved. The manifest is written
last, with sizes and digests for the exported bytes. A failed copy cannot become a completed snapshot.

In an empty account, connect Dropbox from the console. Until then apps receive `NOT_CONFIGURED`. During the
lookup and restore they receive `RESTORE_RUNNING`. Storage accepts a successful empty listing as a new
installation. A provider outage keeps the store closed and retries automatically. The shared copy reader can
try an older complete copy after a damaged one. A restore that failed after it started retries after an hour.
The backup status shows progress. The store never replaces current application authorizations.

The fresh Dropbox connection and local signing state remain in place. Review quota and trash after recovery
and issue new application keys. The service verifies the exported client state before serving. Fixed backup
clients continue to use their current deployment configuration. The next scan reconciles the byte totals.
An ordinary local backup is never selected automatically as an authorization source.

## Restore

The following owner operation is the original restore from a trusted R2 backup. It preserves application
authorizations as of that backup. The automatic path above uses the restricted copy instead.

A restore runs inside the object (`worker/src/restore.ts`, on the apps' shared `sqlRestore` in
[`@ziyixi/backup-kit`](../../packages/backup-kit/README.md)), from its own bucket, and only into an empty StorageState:
no row in any table a backup holds, its own cursor-signing key aside. What others leave in the new object before the
restore, while Dropbox is not connected yet, is no data either, and the restore's start deletes it: an operation run Ops
refused, the counts and recent failures of a backup client's failed calls, a day of failures alone in the daily history,
and the empty tier-A namespace row an upload's start makes, with that day's zero total. The owner starts it with one
call; the Alarm then loads the backup in steps a second apart, each up to 4 MiB of rows from at most 20 parts. Every part is
read, checked against the manifest's SHA-256 and row count, inserted, read back by primary key and compared, and the
cursor moves, in one transaction: a failed step repeats the part without duplicates. Three failed steps in a row fail
the restore; the same call resumes it.

Until it is done, StorageState answers every other request 503 `RESTORE_RUNNING`: the console, the Dropbox callback
and every application request, before the key is even checked (a half-restored key list would refuse some callers
wrongly). The Ops status reports maintenance, and Ops answers no operation run (`unavailable`): a run recorded
meanwhile would be a row the verification does not expect. The last step writes the verification (each table's rows
against the manifest) to the status and lets the store back itself up at once.

### The owner call

`POST /api/v1/backupStatus:restoreBackup` (BackupService's RestoreBackup) with `{"backup": ""}` restores the newest complete backup
(`latest.json`); `{"backup": "backups/<job start>/"}` names one. Repeating it resumes an unfinished restore of the same
backup. It is an owner write like every other: Access, the exact Origin, `X-CSRF-Token: 1` and a JSON body. It answers
the backup status, or `STORE_NOT_EMPTY` (a store with rows), `RESTORE_RUNNING` (another backup while one is
unfinished), `BACKUP_NOT_FOUND` (no complete backup by that name, none yet, or no bucket) and `BACKUP_UNSUPPORTED` (a
format, schema version, table, primary key or column this release does not have).

### Step by step

1. Point Storage at an empty store.
   - **Same account** (StorageState's data was lost or damaged): set `STATE_NAME` in `worker/src/env.ts` to a new
     name, for example `storage-v2`, and release it through main Actions like any change. The Worker now reaches the
     new, empty object; the old one keeps its data and stops its Alarm the next time it fires.
   - **New account** (after a disaster): the rebuild's release creates the Worker and its namespace; "Infra apply"
     creates the bucket. Copy the backup's objects into it, the parts first and `manifest.json` and `latest.json` last.

   Do not connect Dropbox, create a key or change a namespace before step 2: the connection's App key is a row a backup
   holds, so a connected store is not empty. A `STORE_NOT_EMPTY` answer means that happened first: choose another name
   and release again. The apps' second copies and the VPS jobs may call meanwhile: they are refused, and leave no data.
2. Right after that release, start the restore:
   ```sh
   cloudflared access login https://storage.ziyixi.science
   cloudflared access curl https://storage.ziyixi.science/api/v1/backupStatus:restoreBackup -X POST \
     -H 'origin: https://storage.ziyixi.science' -H 'x-csrf-token: 1' -H 'content-type: application/json' --data '{"backup":""}'
   ```
3. Read the status until `restore.state` is `succeeded`:
   ```sh
   cloudflared access curl https://storage.ziyixi.science/api/v1/backupStatus
   ```
   Every `restore.tables` entry has `restored_row_count` equal to `expected_row_count`. On `failed`, `error_code` says
   why (`part_missing`, `part_hash_mismatch`, `insert_failed`, ...); fix the cause and repeat step 2 to resume it. A
   failed `verification_failed` cannot resume: start again from step 1 with another new name.
4. In the console, connect Dropbox again (the restored App key is filled in), then start 重新核对 so the namespace
   totals match what Dropbox holds now. Check that the next backup of the restored store appears.

### After a restore

- **Dropbox.** The backup holds no connection: applications get `NOT_CONFIGURED` until the owner connects again in
  step 4. Their keys work as before: the backup holds every key's hash. On a new account the apps'
  [pull-back](../../docs/backup-second-copies.md#pull-back-on-a-new-account) tries again every five minutes on their
  first day, then every hour, until then.
  Reconnecting forgets the restored scan, as any new connection does; the namespace totals and tiers stay until the next
  scan sets the totals again.
- **Continuations.** A new object signs list continuations with a new key, so a continuation from before the restore
  is refused with `CURSOR_INVALID`: list again from the first page. Continuations expire after 24 hours anyway.
- **Cleanup batches.** A manifest cleanup that was running when the backup was taken goes on from its next step once
  Dropbox is connected again (until then its steps fail and it ends undone or held, never purged); a batch purged
  since the backup reads as trashed, and its purge finds nothing left to delete.
- **Counters and totals.** Everything after the backup is gone: requests counted, keys created or revoked, tiers set and
  bytes written since. A key revoked after the backup is valid again; revoke it once more. The next scan corrects the
  totals.

### What a restore does not cover

- The files in Dropbox, which stay there, and Recall's own Dropbox archive, a separate connection Storage never sees.
- Access, the Worker secrets and the Dropbox connection, which the normal release and the owner's reconnect supply.

## Rehearse locally

`worker/test/runtime/backup.test.ts` runs this page in workerd through the real Worker: a backup made by the same code
is restored into an empty Storage, which refuses other requests until it is done, stops at a missing part and resumes,
verifies every table, refuses a second restore and backs itself up from its Alarm while the owner's scan runs from the
same Alarm; an object the Worker does not route to stays quiet. `worker/test/runtime/cpu.test.ts` measures a restore
and a backup of a store as large as Storage keeps, every step, against a tenth of one Durable Object invocation's CPU.
`worker/test/backup.test.ts` and `worker/test/restore.test.ts` cover the step budgets, the rows left out, failed
steps, a failed job, retention, a failed and resumed restore, a failed verification and the refusals.
`worker/test/copy-source.test.ts` and `worker/test/own-backup.test.ts` exercise split and damaged parts, delayed
connection and automatic recovery. The [rebuild drill](../../tools/rebuild-drill/README.md) verifies a separate
synthetic account can serve files under newly issued permissions.
`bazel test //storage:check` runs them all; the remote commands above are separate, authorized operator work.

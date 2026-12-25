# `@ziyixi/backup-kit`

The package compiles into each app that uses it. Its main entry uses `@ziyixi/worker-kit` for D1 deadlines and
[`@ziyixi/backup-copy`](../backup-copy/README.md) for bucket deadlines. The host also uses
[`@ziyixi/ops-kit`](../ops-kit/README.md). See each application's `[plugins.backup]` in `app.toml`.

## The whole backup (`backupHost`)

What an app writes to be backed up every day, copied to Dropbox, checked on request and seen on Home:

```ts
import { backupHost, backupReport } from '@ziyixi/backup-kit/host';

// In the Durable Object that keeps the clock:
this.backup = backupHost(ctx.storage, {
  job: d1Backup(env.DB, { ... }), // or sqlBackup: what is backed up, and when
  bucket: env.BACKUPS,
  copies: env.BACKUP_COPIES,
  operations: OPERATION_TABLE, // generated from app.toml: backup_now, backup_verify
});
```

- Its Alarm calls `step(now)` and sets itself for `due()`.
- Its Ops entrypoint passes `runOp` and `getOpRun` on, and gives `backupReport(report, now)` to its status.
- `app.toml` names `[plugins.backup]`, `[plugins.second_copy]` and `[plugins.status]`, the bucket, the copy's binding, the
  two operations and the platform capabilities.

D1 statements, batches and bucket calls have a 30-second limit. Storage calls have two minutes. A failed step
can then retry without blocking the Alarm. An app that reads the bucket itself uses `limitedBucket` of
`@ziyixi/worker-kit/dependency`.

The job, the check and the copy take turns: the check and the copy wait while a job runs. All state is in the object, so
no D1 backup holds it, and the keys are the ones the apps stored before, so an app that moves here goes on where its own
code stopped. Only a different scheduled time or a new try starts the backup over. An app's other
operations share the run ledger: `hosts` says what runs them (Mailsort's two mode operations, Model Router's and Watch's
pauses). An app that names no `operations` gets no ledger: Todofy's backup has no operation, and Home, whose operation
queue keeps the runs, starts and reads a check with `startCheck`, `checkProgress` and `lastCheck`.
`backupParts(report, now)` gives the backup's and the second copy's counters and conditions; an app with the operation
`backup_verify` joins `verifyOps(report.verify)`. What each condition costs the owner is on its card (`plugin.toml`).

## A store that restores itself (`storeHost`)

An app whose rows are in its Durable Object's own SQLite takes `storeHost` instead: `backupHost`, and before it the way
back.

```ts
import { storeHost, storeReport } from '@ziyixi/backup-kit/store';

const job = sqlBackup({ ... });
this.backup = storeHost(ctx.storage, { job, restore: sqlRestore(job), bucket: env.BACKUPS, copies: env.BACKUP_COPIES });
```

An empty store that has a backup is an object that lost its data. Its first Alarms fetch the newest second copy when the
bucket is empty too, look for the newest backup and restore it, so nobody has to notice the loss first. While
`settling()` the app refuses its calls and starts nothing that writes, or the restore would find the store in use.
`src/findings.ts` is what a store knows about its own past.

- A Storage that does not answer, or is not connected to Dropbox yet, holds a new store back for `PULL_PATIENCE_MS` (an
  hour), one that does not know the app not at all. Then the app serves its empty store, which goes on asking: a copy
  that turns up later is restored by itself as long as the store is still empty, however long that takes.
- What comes by itself and comes again later would fill that store before its copy does: a device that syncs, a daily
  hand-over, a day to archive. The app refuses it while `expecting(now)`, which is `settling()` and, for at most
  `EXPECT_MS` (seven days), an empty store whose Storage says that it is not connected or is being restored. What must
  not wait is taken all the same: Traces takes its exports, which are no part of a backup.
- Rows that came before the copy did are never touched. The status then says `maintenance_mode` with `store_not_empty`,
  the restore shows as failed with the older backup's name, and `start(<that backup>, now)` puts it in the rows' place:
  after a backup of those rows, which stays in the bucket like any other. A copy that could not be fetched is reported
  the same way, with its own code. Both end after 30 days, when the bucket has dropped the older backup.
- A copy that was found is waited for however long it takes. A backup that cannot be read, and a restore that failed, are
  tried again every `RESTORE_AGAIN_MS` (an hour), and until then the status says `maintenance_mode`:
  `storeReport(report, now)` is `backupReport` with that condition.
- `report(now)` carries the job's record too, which Home's page 后台任务 shows; without the time it leaves the record out.
- `start(named, now)` is the owner's restore of a backup by name, and `status(now)` the owner's view of it all.
  `storeBackupHandlers(error)` (`@ziyixi/backup-kit/store-api`) answers both as the shared API `common.backup.v1`.

## A D1 database that restores itself

Use `d1StoreHost` from `@ziyixi/backup-kit/d1-store` when the backup contains only D1 tables. Pass the database
as `db` and the existing `d1Backup` configuration as `backup`, along with the bucket and copy binding.
The object's Alarm calls `step(now)` and sets itself for `due(now)`. A request calls `serves(now)` and arms the
Alarm before returning. A separate Worker uses `d1Gate(restore.seeds)` after authorization and before accepting
a call. Once the isolate sees rows and no restore marker, it can serve without contacting the object again.

The host never backs up an empty database. When it finds one, it checks the app's backup bucket and second copy.
Storage saying it has no Dropbox connection or is restoring keeps the database closed. If Storage never responds,
the host permits the first write after an hour and keeps looking for a copy while the database stays empty.
A copy that cannot be read keeps the database closed.

- A single D1 batch creates `restore_running` with the chosen prefix only if the database is still empty.
  `restore.seeds` names migration defaults that can give way to restored data. A concurrent write aborts the batch.
- The manifest must match the app's format, applied migration, primary keys and part paths. Earlier migrations can
  omit later tables and columns, in the declared order. Each part is checked against its hash and row count.
  The loader compares each stored row with its original JSON in D1, preserving large integers. Each batch temporarily
  disables the affected triggers and restores them in the same transaction.
- The object records its place after each step. A lost reply can replay the same rows. If the object loses its own
  state, the D1 marker identifies the same backup. A failed step retries after a minute, then hourly after three
  consecutive failures. The final transaction applies the app's `restore.finish` SQL and removes the marker after
  row counts match. [Links](../../links/docs/backup.md) exercises the entire path in workerd.

## The daily backup

The plugin `backup` ([service plugins](../../docs/service-plugins.md)). `src/job.ts` is the job, the same for every app:
one bounded step per Alarm of a Durable Object into the app's own private bucket, its retries, `latest.json`, the
retention, manual backups and what Ops hears. A source says what the rows are and how the manifest holds them:

| Source | Backs up |
| --- | --- |
| `sqlBackup` (`src/write.ts`) | the object's own SQLite |
| `d1Backup` (`src/d1.ts`) | a D1 database |

An app without the host calls four things: `runBackup` in its Alarm, `backupStatus` for its status and its next Alarm,
and for manual backups `startManual` and `manualFacts`. The ready fault tests are `backupFaults()` of
`@ziyixi/service-test/backup`.

### A Durable Object's SQLite (`sqlBackup`)

The layout and the manifest's bytes are the ones the apps always wrote, so their restores, verification and second
copies read old and new backups alike.

    backups/<job start>/tables/<table>/<n:05d>.ndjson.gz   one gzip part per table and step
    backups/<job start>/kv/<n:05d>.ndjson.gz               the KV keys (with kvSkip)
    backups/<job start>/manifest.json                      after every part: a prefix without it is incomplete
    latest.json                                            {"key": "backups/<job start>/"}, after the manifest

`sqlBackup(config)` binds the job to one app. The config says what is the app's:
- `format` and `schemaVersion`, written into every manifest, and `excluded`, the manifest's record of what a backup
  leaves out;
- `clock`, the app's declared job (`(kv) => new ScheduledJob(JOBS['money-backup'], kv)`,
  [worker-jobs](../worker-jobs/README.md)): when a backup runs, is tried again and is given up;
- `excludedTables`, which a backup leaves out and a restore does not fill (a manifest that lists one is refused, unless
  the restore names it in `retiredTables`: a table older backups still hold; `retiredColumns` names, by table, the
  columns a release dropped, whose values a restore leaves out);
- `evidence`, the files of the same bucket that rows name (Books' PDFs, Piano's scores, Traces' days): the manifest lists them, and the
  hosts' second copy holds them too;
- `order`: `rowid` (Home, Personal MCP: each line starts with the rowid, read up to the max rowid the first step
  planned) or `key` (every other app: read by primary key, for a WITHOUT ROWID table or rows a backup filters out);
- `rowFilters` (by key), the rows a backup holds; `noDataRows`, rows that do not make a store non-empty;
- `files` (Watch), the files the rows name in a bucket of the app's own (page texts, pictures; `src/files.ts`): the bucket and
  `keys(sql, after, limit)`, their keys in order. After the tables each file no earlier backup copied is copied once under
  `evidence/<key>`, at most `FILES_PER_STEP` (40) a step; the manifest lists every one with its SHA-256 (`evidence`, with the
  ones the app's bucket lost as `missing`), retention deletes a copy with the last manifest that names it, and the second copy
  sends each once. The app's table `backup_evidence`, which the kit makes and no backup holds, says which are copied. A key must
  never name two contents;
- `kvSkip` (Personal MCP), which turns on the KV family and names the keys it leaves out;
- `manual` (Mailsort, Personal MCP, Watch), manual backups: `trigger` in the manifest and its R2 metadata, the newest manual backup kept
  beside the scheduled ones, and the run's end reported in the step that stores it.

### A D1 database (`d1Backup`)

    backups/<job start>/<table>/<n:05d>.ndjson.gz          one gzip part per table and step

`d1Backup(db, config)` reads each table in pages, in key order or, with `order: 'rowid'`, by rowid up
to the max rowid at the job's start, and writes each row as the JSON array SQLite makes of it.
The config names the `format`, the manifest's `section`, the `clock`, every table with its `columns` and `key`, and
`changes`: a mark of the database (`read(db)`), read at the start and at the end and kept in the manifest under `field`.
Different marks indicate edits during the job. Todofy, whose ledger holds still while a job runs, has
no `changes`, and no `section`: its tables are in the manifest itself. A table's `where` leaves rows out (Model Router's
running calls). `files` adds what the app keeps beside the database: `read(last, started)` gives the next page of lines, read
after every table, stored under `<name>/` and listed in the manifest as `files` (Model Router's request texts from their
own bucket).

### The same for every app

Before writing the manifest or updating `latest.json`, the final step lists the job's own prefix. Every stored
part must still have its recorded size and SHA-256 metadata. A missing or changed part fails this try. The next try
reads the rows again. Restore and verification check the bytes themselves against the manifest.

Steps of `BACKUP_STEP_BYTES` (4 MiB) of row JSON a second apart, a failed step again after a minute, a try failed after
`BACKUP_MAX_ERRORS` (3) failed steps (the clock starts the next one, which reads everything anew), the newest
`BACKUP_KEEP` (30) complete backups (or the app's larger `keep`) kept along with the one the newest passed restore drill
proved (`provenBackup` of the drill record; contracts/backup-retention-v1), and the job's state in the object's KV under
`backup` with the field names the apps always stored. Backups that may live only so long set `expires` (Model Router's
request texts): exactly `keep` scheduled ones are kept, nothing is pinned, and a manual one goes with the scheduled
ones of its age. `backupOps(facts, now)` gives Ops' `backup_age_seconds`, `backup_stale` and `backup_failed`.
`storePart` is exported for Traces, whose daily archive writes files of the same form.

## Restoring (`sqlRestore`) and drills

`src/restore.ts` restores a backup that `sqlBackup` wrote into an empty store of the same Durable Object class, from
the app's own bucket. The apps on `sqlBackup` run it; `sqlRestore(backup, config)` binds it to the app's
`sqlBackup` (its format, schema version, order, row filters, no-data rows and KV family). An app without
`storeHost` keeps its own entry, the owner call that starts it, with its own answers and view, and the config adds what is the app's: `unbound`,
the step's code without a bucket; `verify`, more checks after the row counts (no app has any); `finish`, the app's fresh
start in the last step's transaction, such as Home's sequence gaps and marks.

With `files` it first copies the files the manifest names back into the app's bucket, each checked, one step per Alarm; one
that is there already stays, and one whose copy is gone or differs is counted, not written. A drill only reads the copies, and
one that is gone or differs fails it (`evidence_mismatch`).

A restore goes only into an empty store (or, with `replace`, over the rows the owner gives up for it) and, until it is done, the app refuses every other call and runs nothing else
(`restoreUnfinished`, `restoreDue`). One step per Alarm loads up to `RESTORE_STEP_BYTES` (4 MiB) of rows from at most
`RESTORE_STEP_PARTS` (20) parts: each part's SHA-256 and row count are checked, its rows inserted (by rowid with their
rowids, by key as they are), read back and compared byte for byte, and the cursor moves, in one transaction. A failed
step runs again after `RESTORE_RETRY_MS`; `RESTORE_MAX_ERRORS` (3) in a row fail the restore until the owner, or
`storeHost` an hour later, starts it again. The last step counts every table (and the KV keys) against the manifest, keeps each AUTOINCREMENT sequence at
least at the backup's, runs the app's `finish` and clears the backup job's state, so the store backs itself up at once.
The state lives in the object's KV under `restore`; one written before the kit (Personal MCP's `families`, Storage's
backup time in milliseconds) reads the same.

A drill is the same restore with `{ drill: true }`, into a scratch object of the app's class: the same checks, and the
app's `finish` runs on real data too. Its end, passed or failed, empties the scratch (every table and KV key) in the
same step and keeps only the state with its verification. A drill's state never counts as finished, so the scratch
never serves, backs up or runs the app's work, and the next drill starts over it. `drillTick` (`src/drill.ts`) reads
only a `DrillState` of the scratch. An app that passes its release
(`BUILD_SHA`) to `drillTick` and `drillDue` (Home and Model Router do) tries a failed drill again at once under a new
release instead of a day later, so a fix is proved when it ships. An app whose backups turn over within weeks gives its
own pace (`DrillPace`) to `drillDue` and `drillOps`. Model Router drills every six days, into a scratch table its own object makes.

## Verification (`backup_verify`)

`src/verify.ts` reads an app's newest complete backup back from its own bucket and checks every part against the
manifest. Apps declare `backup_verify` in `app.toml`. Home keeps the operation in its queue and uses the same host
check through `startCheck`, `checkProgress` and `lastCheck`. Verification leaves the bucket unchanged and reports
only counts and codes.

- `readParts(bucket, prefix, format, families)` reads the manifest and checks its own sums. It reads at most
  `MAX_MANIFEST_BYTES` (8 MiB). The manifest must be JSON of the app's `format`, and each family's rows and bytes must
  equal the sums of its parts. It allows at most `MAX_PARTS` parts (10,000). The `families` argument says where the
  manifest keeps its part lists; the job has it (`job.families`).

  `manifestParts` does the same for a manifest's text that the app has already read, such as its second copy
  (whose objects `@ziyixi/backup-copy`'s `partObjects` takes from these parts).
- `verifyStep(bucket, parts, progress)` checks the next parts: up to `PARTS_PER_STEP` (20) of them or `STEP_BYTES`
  (16 MiB), and always at least one. A part must exist, have the manifest's size and SHA-256, and gunzip to the
  manifest's number of rows, one line each. A part of another size is not read. Every part is checked even after a
  problem. Problems are counted by code, and the first one becomes the run's code.
- `startProgress()` gives a run's progress before its first step. `verifyEnd(progress, stopped)` gives its problems and
  code at the end.
- `verifyOps(last)` gives the Ops view:
  - the counters `backup_verify_at_ms`, `backup_verify_ok` and `backup_verify_backup_at_ms`;
  - while the run failed, the signal `backup_verify_failed`.

`src/check.ts` is the run around it, for the host: the run fixes the backup it checks when it starts, takes a step
every `CONTINUE_MS`, tries a failed read again after `VERIFY_RETRY_MS`, ends `storage_error` after `VERIFY_ERRORS`
failures in a row, and records its end in the ledger in the same transaction.

Codes: `manifest_missing`, `manifest_invalid`, `too_many_parts`, `part_missing`, `sha256_mismatch`, `rows_mismatch`.
The run adds `storage_error` and `backup_unconfigured`.

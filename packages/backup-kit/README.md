# `@ziyixi/backup-kit`

The backup steps that several TypeScript apps take in the same way, compiled into each app that uses them. It is
TypeScript source; its main entry has no runtime dependency (Web Crypto and Streams only), so an app that takes only
the steps carries nothing else. `@ziyixi/backup-kit/host` joins it with
[`@ziyixi/backup-copy`](../backup-copy/README.md) and [`@ziyixi/ops-kit`](../ops-kit/README.md).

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

A call of the bucket is given up after 30 seconds and a call of Storage after two minutes, and the step is tried again,
so neither holds the Alarm and what else the object does. An app that reads the bucket itself wraps it in
`limitedBucket`.

The job, the check and the copy take turns: the check and the copy wait while a job runs. All state is in the object, so
no D1 backup holds it, and the keys are the ones the apps stored before, so an app that moves here goes on where its own
code stopped. Home, Links, Mailsort, Model Router, Personal MCP, Tasks and Watch use it. An app's other operations share
the run ledger: `hosts` says what runs them (Mailsort's two mode operations, Model Router's and Watch's pauses). Home's
operation queue keeps the runs, so it names no `operations`: the host then keeps no ledger, and Home starts and reads a
check with `startCheck`, `checkProgress` and `lastCheck`. `backupParts(report, now, severity)` gives the same counters
and conditions with severities of the app's own.

## A store that restores itself (`storeHost`)

An app whose rows are in its Durable Object's own SQLite takes `storeHost` instead: `backupHost`, and before it the way
back. Books, Piano, Programs and Traces use it.

```ts
import { storeHost, storeReport } from '@ziyixi/backup-kit/store';

const job = sqlBackup({ ... });
this.backup = storeHost(ctx.storage, { job, restore: sqlRestore(job), bucket: env.BACKUPS, copies: env.BACKUP_COPIES });
```

An empty store that has a backup is an object that lost its data. Its first Alarms fetch the newest second copy when the
bucket is empty too, look for the newest backup and restore it, so nobody has to notice the loss first. While
`settling()` the app refuses its calls and starts nothing that writes, or the restore would find the store in use.

- A Storage that does not answer holds a new store back for `PULL_PATIENCE_MS` (an hour), one that does not know the app
  not at all. A copy that was found is waited for however long it takes.
- A backup that cannot be read, and a restore that failed, are tried again every `RESTORE_AGAIN_MS` (an hour), and until
  then the status says `maintenance_mode`: `storeReport(report, now)` is `backupReport` with that condition.
- `report(now)` carries the job's record too, which Home's page 后台任务 shows; without the time it leaves the record out.
- `start(named, now)` is the owner's restore of a backup by name, and `status(now)` the owner's view of it all.
  `storeBackupHandlers(error)` (`@ziyixi/backup-kit/store-api`) answers both as the shared API `common.backup.v1`.

## A D1 database that restores itself

An app whose rows are in D1 takes `d1StoreHost` in the object that keeps its clock. Links, Tasks and Todofy use it.

```ts
import { d1StoreHost } from '@ziyixi/backup-kit/d1-store';

this.backup = d1StoreHost(ctx.storage, {
  db: env.DB,
  backup: LINKS_BACKUP, // what d1Backup takes
  restore: LINKS_RESTORE, // optional: seeds, finish
  bucket: env.BACKUPS,
  copies: env.BACKUP_COPIES,
  operations: OPERATION_TABLE,
});
```

A database without a row is one that was lost: in a new account, or because the release points at a new one. The object
fetches the newest second copy when the bucket is empty too, and restores the backup that `latest.json` names. It waits for
Storage as a store does (above), without limit once Storage said that it has no Dropbox yet or restores itself. An empty
database is never backed up, or the newest backup would be one of nothing.

- `serves(now)` says whether the database may be used, and takes the steps that settle an empty one when they are quick.
  The app refuses every call that reads or writes until then, in its Alarm too, or its row keeps the backup out for good. A
  Worker beside the object asks through `d1Gate()`, which looks into the database once per isolate and asks the object
  only about an empty one. The Alarm calls `step(now)` and sets itself for `due(now)`.
- **Production is never written over.** A restore begins with one transaction (`src/d1-restore.ts`) that makes the table
  `restore_running` and fails when any table of the database has a row, also one the backup does not know. Only a complete
  backup whose parts are all in the bucket and whose tables, columns and newest migration this release has gets there.
- Each step loads up to 20 parts or 4 MiB, a megabyte to a statement. The rows go in and are compared with their lines, value for
  value, in one transaction, in which no trigger fires: what triggers wrote is in the backup too. A step whose answer was
  lost runs again without harm, and `restore_running` names the backup, so an object that lost its state goes on with it.
  Foreign keys hold at every step, so `tables` names a parent before its children.
- The last transaction compares the counts, runs the app's `finish` (tables the backup leaves out because others tell what
  is in them, rows of a moment later than the rest) and drops `restore_running`. AUTOINCREMENT sequences are at the highest
  row by then; full-text tables are the app's to rebuild in `finish`, and none of the three has one.
- `seeds` names the rows migrations write, as SQL that matches them unchanged: a database with nothing else is empty.
- A migration that rewrites rows runs on the empty database before the restore. When it lands between a backup and its
  restore the old rows come back as they were, so such a migration needs its work in `finish` too until every kept backup
  is newer.
- Under `wrangler dev` no Storage answers, so an empty local database serves after an hour. One row of any table opens it
  at once.

## The daily backup

The plugin `backup` ([service plugins](../../docs/service-plugins.md)). `src/job.ts` is the job, the same for every app:
one bounded step per Alarm of a Durable Object into the app's own private bucket, its retries, `latest.json`, the
retention, manual backups and what Ops hears. A source says what the rows are and how the manifest holds them:

| Source | Backs up | Used by |
| --- | --- | --- |
| `sqlBackup` (`src/write.ts`) | the object's own SQLite | Books, Home, Mailsort, Money, Personal MCP, Piano, Programs, Storage, Traces, Watch |
| `d1Backup` (`src/d1.ts`) | a D1 database | Links, Model Router, Tasks, Todofy |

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
  the restore names it in `retiredTables`: a table older backups still hold);
- `evidence`, the files of the same bucket that rows name (Books' PDFs, Piano's scores, Traces' days): the manifest lists them, and the
  hosts' second copy holds them too;
- `order`: `rowid` (Home, Personal MCP: each line starts with the rowid, read up to the max rowid the first step
  planned) or `key` (Mailsort, Money, Storage, Watch: read by primary key, for a WITHOUT ROWID table or rows a backup filters out);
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

`d1Backup(db, config)` reads each table in pages, in key order or, with `order: 'rowid'` (Tasks), by rowid up to the max
rowid at the job's start, and writes each row as the JSON array SQLite makes of it.
The config names the `format`, the manifest's `section`, the `clock`, every table with its `columns` and `key`, and
`changes`: a mark of the database (`read(db)`), read at the start and at the end and kept in the manifest under `field`.
Edits go on meanwhile, and the two marks then differ. A table's `where` leaves rows out (Model Router's
running calls). `files` adds what the app keeps beside the database: `read(last, started)` gives the next page of lines, read
after every table, stored under `<name>/` and listed in the manifest as `files` (Model Router's request texts from their
own bucket).

### The same for every app

Steps of `BACKUP_STEP_BYTES` (4 MiB) of row JSON a second apart, a failed step again after a minute, a try failed after
`BACKUP_MAX_ERRORS` (3) failed steps (the clock starts the next one, which reads everything anew), the newest
`BACKUP_KEEP` (30) complete backups (or the app's larger `keep`) kept along with the one the newest passed restore drill
proved (`provenBackup` of the drill record; contracts/backup-retention-v1), and the job's state in the object's KV under
`backup` with the field names the apps always stored. Backups that may live only so long set `expires` (Model Router's
request texts): exactly `keep` scheduled ones are kept, nothing is pinned, and a manual one goes with the scheduled
ones of its age. `backupOps(facts, now, severity)` gives Ops' `backup_age_seconds`, `backup_stale` and `backup_failed`.
`storePart` is exported for Traces, whose daily archive writes files of the same form.

## Restoring (`sqlRestore`) and drills

`src/restore.ts` restores a backup that `sqlBackup` wrote into an empty store of the same Durable Object class, from
the app's own bucket. The apps on `sqlBackup` run it; `sqlRestore(backup, config)` binds it to the app's
`sqlBackup` (its format, schema version, order, row filters, no-data rows and KV family). Each app keeps its own
entry, the owner call that starts it, with its own answers and view, and the config adds what is the app's: `unbound`,
the step's code without a bucket; `verify`, more checks after the row counts (Personal MCP's delivery totals);
`finish`, the app's fresh start in the last step's transaction (Home's, Personal MCP's and Watch's sequence gaps and marks).

With `files` it first copies the files the manifest names back into the app's bucket, each checked, one step per Alarm; one
that is there already stays, and one whose copy is gone or differs is counted, not written. A drill only reads the copies, and
one that is gone or differs fails it (`evidence_mismatch`).

A restore goes only into an empty store and, until it is done, the app refuses every other call and runs nothing else
(`restoreUnfinished`, `restoreDue`). One step per Alarm loads up to `RESTORE_STEP_BYTES` (4 MiB) of rows from at most
`RESTORE_STEP_PARTS` (20) parts: each part's SHA-256 and row count are checked, its rows inserted (by rowid with their
rowids, by key as they are), read back and compared byte for byte, and the cursor moves, in one transaction. A failed
step runs again after `RESTORE_RETRY_MS`; `RESTORE_MAX_ERRORS` (3) in a row fail the restore until the owner starts it
again. The last step counts every table (and the KV keys) against the manifest, keeps each AUTOINCREMENT sequence at
least at the backup's, runs the app's `finish` and clears the backup job's state, so the store backs itself up at once.
The state lives in the object's KV under `restore`; one written before the kit (Personal MCP's `families`, Storage's
backup time in milliseconds) reads the same.

A drill is the same restore with `{ drill: true }`, into a scratch object of the app's class: the same checks, and the
app's `finish` runs on real data too. Its end, passed or failed, empties the scratch (every table and KV key) in the
same step and keeps only the state with its verification. A drill's state never counts as finished, so the scratch
never serves, backs up or runs the app's work, and the next drill starts over it. `drillTick` (`src/drill.ts`) reads
only a `DrillState` of the scratch. An app that passes its release
(`BUILD_SHA`) to `drillTick` and `drillDue` (Home does) tries a failed drill again at once under a new release instead
of a day later, so a fix is proved when it ships. An app whose backups turn over within weeks gives its own pace
(`DrillPace`) to `drillDue` and `drillOps`. Model Router drills every six days, into a scratch table its own object makes.

## Verification (`backup_verify`)

`src/verify.ts` reads an app's newest complete backup back from its own bucket and checks every part against the
manifest. Every app on the host runs it. It creates and deletes nothing, and it reports only
counts and codes, never content.

- `readParts(bucket, prefix, format, families)` reads the manifest and checks its own sums. It reads at most
  `MAX_MANIFEST_BYTES` (8 MiB). The manifest must be JSON of the app's `format`, and each family's rows and bytes must
  equal the sums of its parts. It allows at most `MAX_PARTS` parts (10,000). The `families` argument says where the app
  keeps its part lists:
  - Home: its tables.
  - Personal MCP: its tables and its KV keys.
  - a D1 database: its section's tables (`d1Backup`'s `families`).

  `manifestParts` does the same for a manifest's text that the app has already read, such as its second copy
  (whose objects `@ziyixi/backup-copy`'s `partObjects` takes from these parts).
- `verifyStep(bucket, parts, progress)` checks the next parts: up to `PARTS_PER_STEP` (20) of them or `STEP_BYTES`
  (16 MiB), and always at least one. A part must exist, have the manifest's size and SHA-256, and gunzip to the
  manifest's number of rows, one line each. A part of another size is not read. Every part is checked even after a
  problem. Problems are counted by code, and the first one becomes the run's code.
- `startProgress()` gives a run's progress before its first step. `verifyEnd(progress, stopped)` gives its problems and
  code at the end.
- `verifyOps(last, severity)` gives the Ops view:
  - the counters `backup_verify_at_ms`, `backup_verify_ok` and `backup_verify_backup_at_ms`;
  - while the run failed, the signal `backup_verify_failed`.

`src/check.ts` is the run around it, for the host: the run fixes the backup it checks when it starts, takes a step
every `CONTINUE_MS`, tries a failed read again after `VERIFY_RETRY_MS`, ends `storage_error` after `VERIFY_ERRORS`
failures in a row, and records its end in the ledger in the same transaction. Home still keeps that run itself.

Codes: `manifest_missing`, `manifest_invalid`, `too_many_parts`, `part_missing`, `sha256_mismatch`, `rows_mismatch`.
The app adds `storage_error` and `backup_unconfigured`.

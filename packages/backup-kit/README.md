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

The job, the check and the copy take turns: the check and the copy wait while a job runs. All state is in the object, so
no D1 backup holds it, and the keys are the ones the apps stored before, so an app that moves here goes on where its own
code stopped. Links and Tasks use it.

## The daily backup

The plugin `backup` ([service plugins](../../docs/service-plugins.md)). `src/job.ts` is the job, the same for every app:
one bounded step per Alarm of a Durable Object into the app's own private bucket, its retries, `latest.json`, the
retention, manual backups and what Ops hears. A source says what the rows are and how the manifest holds them:

| Source | Backs up | Used by |
| --- | --- | --- |
| `sqlBackup` (`src/write.ts`) | the object's own SQLite | Home, Money, Personal MCP, Storage |
| `d1Backup` (`src/d1.ts`) | a D1 database | Links, Tasks |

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
- `runMinute`, the UTC minute of the daily start;
- `excludedTables`, which a backup leaves out and a restore does not fill (a manifest that lists one is refused, unless
  the restore names it in `retiredTables`: a table older backups still hold);
- `order`: `rowid` (Home, Personal MCP: each line starts with the rowid, read up to the max rowid the first step
  planned) or `key` (Money, Storage: read by primary key, for a WITHOUT ROWID table or rows a backup filters out);
- `rowFilters` (by key), the rows a backup holds; `noDataRows`, rows that do not make a store non-empty;
- `kvSkip` (Personal MCP), which turns on the KV family and names the keys it leaves out;
- `manual` (Personal MCP), manual backups: `trigger` in the manifest and its R2 metadata, the newest manual backup kept
  beside the scheduled ones, and the run's end reported in the step that stores it.

### A D1 database (`d1Backup`)

    backups/<job start>/<table>/<n:05d>.ndjson.gz          one gzip part per table and step

`d1Backup(db, config)` reads each table in pages, in key order or, with `order: 'rowid'` (Tasks), by rowid up to the max
rowid at the job's start, and writes each row as the JSON array SQLite makes of it.
The config names the `format`, the manifest's `section`, the `runMinute`, every table with its `columns` and `key`, and
`changes`: a mark of the database (`read(db)`), read at the start and at the end and kept in the manifest under `field`.
Edits go on meanwhile, so a restore warns when the two marks differ.

### The same for every app

A job a day, steps of `BACKUP_STEP_BYTES` (4 MiB) of row JSON a second apart, a failed step again after a minute, a
job failed after `BACKUP_MAX_ERRORS` (3) failed steps and started again an hour later (or at the next daily start
after 3 failed jobs), the newest `BACKUP_KEEP` (30) complete backups (or the app's larger `keep`) kept along with the
one the newest passed restore drill proved (`provenBackup` of the drill record; contracts/backup-retention-v1), and
the job's state in the object's KV under `backup` with the field names the apps always stored. `backupOps(facts, now,
severity)` gives Ops' `backup_age_seconds`, `backup_stale` and `backup_failed`. The leaf steps (`storePart`,
`timestamp`, `nextDaily`, `partKey`, `rowLine`, `backupLog`, `applyRetention`) are exported for apps whose job
differs: Mailsort (WITHOUT ROWID tables read by key, its own value encoding) and Watch (evidence copies) store their
parts, name them, time their daily start and report to Ops with them, and keep their own jobs, state and retention.

## Restoring (`sqlRestore`) and drills

`src/restore.ts` restores a backup that `sqlBackup` wrote into an empty store of the same Durable Object class, from
the app's own bucket. Home, Money, Personal MCP and Storage run it; `sqlRestore(backup, config)` binds it to the app's
`sqlBackup` (its format, schema version, order, row filters, no-data rows and KV family). Each app keeps its own
entry, the owner call that starts it, with its own answers and view, and the config adds what is the app's: `unbound`,
the step's code without a bucket; `verify`, more checks after the row counts (Personal MCP's delivery totals);
`finish`, the app's fresh start in the last step's transaction (Home's and Personal MCP's sequence gaps and marks).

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
only a `DrillState` of the scratch: Mailsort and Watch, whose restores are their own (their backups keep their own
layout), give their drill mode's state in that shape with their `drillView`. An app that passes its release
(`BUILD_SHA`) to `drillTick` and `drillDue` (Home does) tries a failed drill again at once under a new release instead
of a day later, so a fix is proved when it ships.

## Verification (`backup_verify`)

`src/verify.ts` reads an app's newest complete backup back from its own bucket and checks every part against the
manifest. Home and Personal MCP run it, and every app on the host. It creates and deletes nothing, and it reports only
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
failures in a row, and records its end in the ledger in the same transaction. Home and Personal MCP still keep the run
themselves: - which backup it checks, fixed when the run starts; - where its progress is stored; - when its steps run
(its Alarm, a step every `CONTINUE_MS`, never while a backup job runs); - what happens after a failed read: try again
`VERIFY_RETRY_MS` later, and end the run `storage_error` after `VERIFY_ERRORS` failures in a row; - how the run's end
reaches its run ledger or operation queue.

Codes: `manifest_missing`, `manifest_invalid`, `too_many_parts`, `part_missing`, `sha256_mismatch`, `rows_mismatch`.
The app adds `storage_error` and `backup_unconfigured`.

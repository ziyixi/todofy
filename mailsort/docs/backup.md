# Backup and restore

The SQLite Durable Object `MailsortState` (object `mailsort-v1`) is the only copy of the owner's settings, saved
prompt, priority labels, decisions and verdicts, write ledger with its undo data, historical examples, model usage and
counters. Mailsort backs it up itself every day into its private R2 bucket `mailsort-backups`, makes one more backup
the same way when Home asks for it (`backup_now`, below), and restores a backup into an empty object through its owner
API. Gmail stays the mailbox: labels on mail are Gmail's, not the backup's.

## What the daily backup holds

`worker/src/backup.ts` (storing its parts with [`@ziyixi/backup-kit`](../../packages/backup-kit/README.md)) reads the
schema from SQLite itself, so every table is copied, including one a later release adds, with its `CREATE` statement and
indexes. Nothing in the store is a cache the app could rebuild, so nothing is left out:

| Table | Holds |
| --- | --- |
| `meta` | Settings and the selected provider, the saved base prompt and personal rules, priority setup, schedule, Gmail sync and auth state, provider errors and holds, the schema version |
| `labels` | P1-P4 and the historical labels with their Gmail identities |
| `pending` | Mail waiting for a decision, with attempts and deferrals |
| `decisions` | Every decision and verdict; content columns until their 14-day clearing |
| `review` | The historical review queue |
| `examples` | Historical masked examples and their embeddings (blobs) |
| `ledger` | Every Gmail write with its original labels and Inbox position (the undo data) |
| `usage`, `flow`, `claude_usage`, `codex_usage` | Daily counters, the flow counters, recorded Claude usage and cost (the monthly budget), historical Codex rows |
| `feedback` | Label changes read from Gmail history, waiting to become verdicts |
| `requests` | AIP-155 request receipts (one day) |
| `retired_labels`, `gmail_parents`, `trusted_domains`, `label_aliases` | Label identity history |
| `replay` | The retired replay evaluation's results |
| `label_merge_jobs`, `label_merge_items`, `label_merge_hides` | The finished label consolidation's records |
| `unread_batch` | The explicit unread batch and its progress |
| `op_runs` | Home's operation runs (`backup_now`, ops.catalog.v1): codes, times and counts only |

Not in the backup, by design:

- the object's key-value storage: only the backup job's, a restore's and the restore drill's own state;
- the alarm, the next pass time and the Gmail access token, which live in memory or are armed again;
- the Gmail OAuth grant (`GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`): Worker secrets the owner puts
  with `deploy/mint-token.mjs`, never in the store. A restore needs them unchanged on the Worker; after a lost Worker,
  put them again with `deploy/mint-token.mjs`;
- code and configuration (git), Access and the bucket (`infra/`), the Access owner identity (GitHub secrets) and Model
  Router's own state and provider consoles.

## Schedule, steps and layout

The object's own Alarm runs the job daily at 11:41 UTC, and at once when the object has no backup state: right after
the release that bound the bucket, or right after a restore. No cron, secret or other service is involved. A store with
none of the owner's records (a new object before its setup or restore) is not backed up.

While a job runs (a minute or so) the pipeline waits, so the copy is one moment of the pipeline; only an owner edit
made during the job may be partly in it. The job works in steps a second apart, each bounded for Workers Free: the
plan, then pages stored as parts (at most 32 parts and 8 MiB of rows per step, a part at most 5,000 rows and about
1 MiB), then the manifest. A cursor moves only after its part is stored; a failed step runs again from the parts
stored, overwriting the same keys. Three failed steps in a row, or a job running over 30 minutes, fail the job; it
starts again 6 hours later, and after three failed jobs in a row at the next daily start.

```text
backups/<job start>/<table>/<n>.ndjson.gz   gzip NDJSON, one JSON array per row in the manifest's column order
backups/<job start>/manifest.json           written after every part: a prefix without it is incomplete
latest.json                                 {"key": "backups/<job start>/"}, written after the manifest
```

`<job start>` is the UTC second the job started, `2026-10-28T114100Z`. The manifest (`mailsort-backup-v1`) records
the object's name, the schema version, what started the job (`trigger`: `scheduled` or `manual`; absent in a manifest
written before `backup_now`) and every table with its statement, indexes, columns, key, rows and each part's row count
and SHA-256 (also in the part's R2 metadata). The manifest object's own R2 metadata holds the same `trigger`. A rowid table's rows carry their rowid; a `WITHOUT ROWID`
table's are in key order. A value is JSON: `null`, a number, a string, `{"blob": <base64>}` or `{"real": "Infinity"}`.

## Manual backups (`backup_now`)

Home's operation `backup_now` (ops.catalog.v1 on the `Ops` entrypoint, `worker/src/op-runs.ts`) asks for one more
backup. It is the daily job for one run, marked manual: the run queues it, and the next Alarm step, about a second
later, starts it before a scheduled job that falls due meanwhile (it is refused while one is due). While it copies (a
minute or so, at most 30 minutes) the pipeline waits exactly as during the daily job: no Gmail sync, model request or
label write; the owner's edits go on. It leaves the daily start and a failed job's retries where they were (a
scheduled job that falls due meanwhile starts once it ends), and ends like any job: a success is the newest backup
(`latest.json`, `backup_stale` and `backup_failed` clear), a failure is the last job failed (`backup_failed`) and is
not retried. After a failed job, `backup_failed` stays up while later jobs run, until one succeeds.

It is refused, and starts nothing, without the bucket's binding (`backup_unconfigured`: the deployment's only backup
switch), on a store without the owner's records (`store_empty`), once a run already started this UTC day, a failed one
included (`daily_cap`), while a job runs or waits or the scheduled one is due (`busy`), and within 20 hours of the last
complete backup (`recent_backup`). The object's table `op_runs` keeps each run (a started one 30 days, a refused one a
day, at most 1,000 of each), codes, times and counts only; the daily backup holds it like every table. A run whose job
is gone reads `failed`: `run_lost` after a restore of the backup it was making, `backup_unconfigured` when the binding
went away before its job started. While a restore is unfinished, Home's calls answer `unavailable` and write nothing.

## Retention

Retention is in code, never an R2 lifecycle rule, so a stopped job never ages out the last good copies. After each new
complete backup, the newest 30 complete scheduled backups are kept, and beside them the newest complete manual one (no
age limit: it stays until a later `backup_now` completes; a failed or refused one leaves it); a manual backup never
takes a scheduled one's place. Older complete ones and every incomplete prefix older than the new one are deleted,
each prefix with all its objects. A manifest object without the `trigger` metadata (written before `backup_now`, or
put back by `tools/backup-restore.ts upload`) counts as scheduled. A job never rewrites or deletes a kept backup.

Backup size and work are measured from the actual manifest and run state. Account quotas are shared; this is not a billing or restore-time guarantee.

## Ops

Home's mailsort tile reports `backup_age_seconds` and `last_backup_at`, and two app-only signals: `backup_stale`
(critical: no complete backup, scheduled or manual, for 3 days; before the first, 3 days after the first job) and
`backup_failed` (warning: the last job failed). The status names the capability `op_catalog`: Home may start
`backup_now`.

The owner reads the same facts at `GET /api/v1/backupStatus` (common.backup.v1's BackupService, beside the v2 API):
the job's `state`, `last_backup_time` and `last_backup`, the second copy and the last restore (step 5 below).

## Second copy

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`mailsort`, `mailsort-copies`; `worker/src/second-copy.ts`, the shared `@ziyixi/backup-copy`), so a loss of the
account's R2 leaves a copy elsewhere ([second copies](../../docs/backup-second-copies.md)):

- After a backup completes, scheduled or manual, the object's alarm copies it a second apart when neither a restore nor
  a backup step is due, so never while a job or a restore runs and never holding the pipeline up: each step at most 10
  objects or 32 MiB, its parts table by table and the manifest last, each under its key in `mailsort-backups`. A copy
  is complete only once its manifest is there. Storage is create-only: a key already there with the same content is
  taken as copied, one with other content ends the copy `copy_conflict` and is never overwritten. A failed step is
  tried again a minute later from the object it stopped at, reading that object's metadata first; three in a row end
  the copy `storage_error`, and a copy that ended failed is tried again from there an hour later, three times for a
  backup.
- Home's mailsort tile reports `second_copy_at_ms` and `second_copy_backup_at_ms` once a copy completed, and the
  warnings `second_copy_failed` (its code counted) and `second_copy_stale` (no copy of a backup from the last three
  days). Without the binding nothing is copied or reported. Its state is the object's key `second_copy`, beside the
  backup's, outside every table a backup holds; a restore never reads the copy.
- **New account.** Before its first copy the object checks the namespace (the package's
  [pull-back](../../packages/backup-copy/README.md#pull-back), state key `second_copy_pull`, kept out of backups
  like the copy's): when the bucket lacks the newest complete copy, as a new account's empty bucket does, it puts
  that copy back under the same keys, the manifest last, and points `latest.json` at it when the bucket has
  none, so the restore below finds it. Until Storage has restored itself and is connected to Dropbox it tries again every hour
  and `second_copy_failed` names what it waits for. On an account that has its bucket the check is one listing and ends
  `present`. Storage's [rolling retention](../../docs/backup-second-copies.md#rolling-retention) keeps the newest seven copies and the newest one a drill proved, and retires older ones into the namespace's trash for 14 days; for an older copy, download its `backups/<job start>/` into a bucket and restore as below.

## Restore

### A recent mistake

Cloudflare keeps 30 days of point-in-time recovery for SQLite Durable Objects, but it can only be triggered by code
inside the object (`getBookmarkForTime` and `onNextSessionRestoreBookmark`). Mailsort has no such call, so it is not a
path today; use a daily backup.

### Into an empty store

A restore loads a backup into an empty store only: no labels, decisions, ledger or other records. A new object fills
`meta`, `pending`, `usage`, `requests` and `op_runs` by itself before its setup (history registration, counters, and
the `backup_now` runs Home had refused there); the restore replaces them. It never loads over a store that holds the
owner's records.

`PRIV` is a private directory outside the repository, for example an owner-controlled isolated recovery location.
The files written there hold the owner's mail metadata; delete them afterwards.

1. Choose and check the backup. From `mailsort/`, download the newest one (or `--backup backups/<job start>/`; the R2
   dashboard lists the prefixes). `download` checks every part's SHA-256, row count and width:
   ```sh
   node tools/backup-restore.ts download --out "$PRIV/restore" --remote
   ```
   It prints `backup backups/<job start>/` and a `PASS` line per table. `sqlite --in "$PRIV/restore" --out
   "$PRIV/mailsort.sqlite"` loads the same data into a local SQLite file to read without Cloudflare. A `backup_now`
   that completes moves `latest.json` and deletes the older manual backup: download right after choosing, do not start
   `backup_now` in Home meanwhile, and if the download stops on a missing part, choose again.
2. Get an empty store. Change `MAILSORT_OBJECT` in `worker/src/env.ts` from `mailsort-v1` to a new name
   (`mailsort-v2`), commit, and release it through the main Actions workflow as usual. The Worker now routes the owner
   API and Ops to the new, empty object. The former object's alarm ends at its next run without a pass, so it never
   writes to Gmail again; its data stays as it was, readable by switching the name back. After losing the Worker or
   its namespace, a fresh deploy already gives an empty `mailsort-v1`. Until the restore starts, the new object only
   registers Gmail history: classification waits for the priority labels the backup holds. Do not run the priority
   setup in the new object: its labels would make the store non-empty.
3. Only when `mailsort-backups` lacks that backup (a new account, a deleted bucket, a scheduled copy older than the
   newest 30, or a manual copy older than the newest manual one): put the download back,
   ```sh
   node tools/backup-restore.ts upload --in "$PRIV/restore" --bucket mailsort-backups --remote
   ```
   Do it after step 2: from then on no object runs a backup job, so no retention can delete the copy before the restore
   has read it (the former object's next daily job would delete a copy older than the newest 30; an uploaded copy
   counts as scheduled).
4. Start the restore. On `https://sort.ziyixi.science/`, signed in through Access, open the browser console and run
   ```js
   await (await fetch('/api/v1/backupStatus:restoreBackup', {
     method: 'POST',
     headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': '1' },
     body: JSON.stringify({ name: 'backupStatus', backup: 'backups/<job start>/' }),
   })).json()
   ```
   This is common.backup.v1's BackupService (proto/common/backup/v1), which the Worker serves beside the v2 API; an
   empty `backup` restores the newest complete one (`latest.json`). It answers the backup status with
   `restore.state: "running"`, or a refusal: `STORE_NOT_EMPTY` (the store holds records: nothing was changed),
   `BACKUP_NOT_FOUND` (no complete backup by that name, none, or no bucket), `BACKUP_UNSUPPORTED` (unreadable or newer
   than this release), `RESTORE_RUNNING` (another backup is being restored; the same one answers its progress). It is an
   ordinary owner mutation: Access, the same-origin check and the CSRF header apply.
5. Watch it with `await (await fetch('/api/v1/backupStatus')).json()`: its `restore`. The object drops the new store's
   tables, creates the backup's schema, then loads the parts in steps a second apart, checking each part's SHA-256 and
   row count before inserting it. It writes at most 50,000 SQLite rows (indexes included) per UTC day, half the
   account's free allowance, which every Durable Object shares: a larger store continues at `resume_time`. A decision or
   ledger row costs about five of them (its indexes), so a store with 30,000 decisions and as many ledger rows takes
   about six days; the manifest's row counts give the estimate before step 4. Until it succeeds every other mutation
   answers `RESTORE_RUNNING`, and neither the pipeline nor the backup runs.
6. When `restore.state` is `succeeded`, `restore.tables` is the verification: every table's rows counted in the store
   (`restored_row_count`) against the manifest (`expected_row_count`). The store is migrated from the backup's schema
   version, then a new backup of it runs at once and Home shows its age. Check the UI's queues and settings.

A failed restore shows `restore.state: "failed"` and an `error_code` (`part_checksum`, `part_missing`, `part_rows`,
`manifest_missing`, `manifest_invalid`, `count_mismatch`, `storage_error`); mutations stay refused. Fix the cause (step
3 puts back a damaged backup) and run step 4 again: it starts over from an empty schema.

### What the restored state does, and does not

- Nothing is sent to Gmail again. A ledger intent in flight in the backup (`intended`) fails with `last_code`
  `restored`, its decision only recorded; an undo in flight (`undo_intended`) leaves its write `applied`. An unfinished
  explicit unread batch ends: the mail it still waited for is skipped; start a new batch if wanted.
- Intake resumes from the mailbox's current state: the Gmail history cursor is dropped, so the next pass starts history
  there, and label changes made since the backup are never read as the owner's feedback. Mail that arrived since is
  picked up by the ordinary bounded catch-up of recent unclassified Inbox mail (48 hours); older mail stays as it is.
- Writes the former object made after the backup are not in the restored ledger, so the app cannot undo them; the
  labels stay in Gmail. Recorded Claude usage, mode, limits and prompts come back as they were backed up.

### Drill mode

`startDrill` (`worker/src/restore.ts`) runs this same restore for the monthly restore drill of `packages/backup-kit`
(`src/drill.ts`): the newest complete backup (`latest.json`) into a scratch object of the class, with every check, the
migration and the restored state's safety above on real rows. It skips the daily share of SQLite writes: the account
is on Workers Paid, and a drill that waited for the next UTC day would only reach the drill's 6-hour deadline. Its end,
passed or failed, drops every table and keeps only the restore's state, which stays unfinished, so the scratch never
runs a pass or a backup, and the next drill starts over it. `drillView` gives the shared drill its outcome: `done` with
every table's rows against the manifest, or `failed` with the step's code.

MailsortState runs it every month (`worker/src/state.ts`): once the store's first complete backup exists, the
main object's Alarm calls the kit's `drillTick` whenever `drillDue` comes (a drill every 30 days, a day after one that
failed or was refused, the running one read back every 5 minutes, failing `drill_timeout` after 6 hours). The drill
runs in the object named `restore-drill-own`, which the Worker never addresses: `drillStart` and `drillState` answer
only there, and its Alarm runs only the restore's steps and arms nothing once the drill ended. The main object keeps
the drill's record under the key-value key `own_restore_drill` (not in any backup); its Ops reports
`restore_drill_age_hours` once one passed and two warnings, `restore_drill_failed` (the newest drill failed, its code
as a metric) and `restore_drill_stale` (no passed drill for 35 days), as `app.toml` declares
(`[platform.restore_drill] by = "self"`).

## Rehearse locally

`worker/test/runtime/backup.test.ts` runs the whole path in workerd: a populated object backs itself up from its alarm
into a local R2 bucket, a second, empty one restores it through the owner API, and every table matches row for row
and value for value (its SQLite type included), with the schema; then the pipeline resumes without a Gmail write. It
also covers a damaged part and a restart, the daily write allowance, in-flight writes, the Ops view and this tool's
download with wrangler. `backup.test.ts` covers failed steps, a failed job, an empty store, manual jobs, retention and
the drill mode (a scratch checked and emptied, started over, refused, failed) against an in-memory R2 bucket,
`runtime/backup.test.ts` the monthly drill itself (the main object's call, the scratch's steps, the passed record and
its Ops counter), `ops-golden.test.ts` its two warnings, `runtime/ops.test.ts` runs `backup_now` through the `Ops` entrypoint (and a restore of
a manual backup), and `cpu.test.ts` measures the heaviest backup and restore steps and Home's calls. `bazel test //mailsort/tools:check`
covers the tool on synthetic backups. The same commands work on a local bucket with `--local --persist-to <dir>` in
place of `--remote`.

The committed synthetic build/test path is `bazel test //mailsort:check`. Runtime backup/restore tests and tool checks are selected as leaves from that facade; remote recovery commands above are separate authorized operator work.

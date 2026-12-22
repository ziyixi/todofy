# Backup and restore

The SQLite Durable Object `MailsortState` (object `mailsort-v1`) is the only copy of the owner's settings, saved
prompt, priority labels, decisions and verdicts, write ledger with its undo data, historical examples, model usage and
counters. Mailsort backs it up itself every day into its private R2 bucket `mailsort-backups`, makes one more backup
the same way when Home asks for it (`backup_now`, below), and restores a backup into an empty object through its owner
API. Gmail stays the mailbox: labels on mail are Gmail's, not the backup's.

## What the daily backup holds

`worker/src/backup.ts` names what the shared job of [`@ziyixi/backup-kit`](../../packages/backup-kit/README.md) copies.
It reads the schema from SQLite itself, so every table is copied, including one a later release adds, with its `CREATE`
statement. Nothing in the store is a cache the app could rebuild, so only the schema version stays out: the manifest
holds it, and a new object's own row says which tables it has.

| Table | Holds |
| --- | --- |
| `meta` | Settings and the selected provider, the saved base prompt and personal rules, priority setup, schedule, Gmail sync and auth state, provider errors and holds |
| `labels` | P1-P4 and the historical labels with their Gmail identities |
| `pending` | Mail waiting for a decision, with attempts and deferrals |
| `decisions` | Every decision and verdict; content columns until their 14-day clearing |
| `review` | The historical review queue |
| `examples` | Historical masked examples and their embeddings (blobs) |
| `ledger` | Every Gmail write with its original labels and Inbox position (the undo data) |
| `usage`, `flow`, `claude_usage`, `codex_usage` | Daily counters, the flow counters written until 2026-12-22, recorded Claude usage and cost (the monthly budget), historical Codex rows |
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

## Schedule and layout

`app.toml` declares the job `mailsort-backup`: daily at 11:41 UTC, on the object's own Alarm. A look records the slot it
owes and backs the store up; one that was missed is made up once, and a job that fails three steps in a row is tried again
an hour later, for up to 24 hours ([scheduled jobs](../../docs/jobs.md)). An object without a record of a backup, right
after a restore for example, backs itself up at once. A store with none of the owner's records (a new object before its
setup or restore) is not backed up.

While a job runs (a minute or so) the pipeline waits, so the copy is one moment of the pipeline; only an owner edit
made during the job may be partly in it. The steps, their bounds and the checks are the kit's.

```text
backups/<job start>/tables/<table>/<n>.ndjson.gz   gzip NDJSON, one JSON array per row, in primary key order
backups/<job start>/manifest.json                  written after every part: a prefix without it is incomplete
latest.json                                        {"key": "backups/<job start>/"}, written after the manifest
```

`<job start>` is the UTC second the job started, `2026-10-28T114100Z`. The manifest (`mailsort-backup-v2`) records the
schema version, what started the job (`trigger`: `scheduled` or `manual`, also in the manifest object's R2 metadata) and
every table with its statement, columns, rows and each part's row count and SHA-256.

An older backup is `mailsort-backup-v1`, a layout of its own that this release does not read ([how to restore
one](#a-backup-of-the-former-layout)); the first release with v2 made a new backup at once. Retention counts both alike.

## Manual backups (`backup_now`)

Home's operation `backup_now` (ops.catalog.v1 on the `Ops` entrypoint) asks for one more backup: the daily job for one
run, marked manual. The next Alarm step, about a second later, starts it, and while it copies the pipeline waits exactly as
during the daily job: no Gmail sync, model request or label write; the owner's edits go on. It leaves the daily job where
it was and ends like any job: a success is the newest backup (`latest.json`, `backup_stale` and `backup_failed` clear), a
failure is the last job failed (`backup_failed`) and is not retried.

It is refused, and starts nothing, without the bucket's binding (`backup_unconfigured`: the deployment's only backup
switch), on a store without the owner's records (`store_empty`), once a run already started this UTC day, a failed one
included (`daily_cap`), while a job runs (`busy`), and within 20 hours of the last complete backup (`recent_backup`). The
object's table `op_runs` keeps each run, codes, times and counts only; the daily backup holds it like every table. While a
restore is unfinished, Home's calls answer `unavailable` and write nothing.

## Retention

Retention is in code, never an R2 lifecycle rule, so a stopped job never ages out the last good copies: the newest 30
complete scheduled backups are kept, and beside them the newest complete manual one, whatever its age. A backup put back by
`tools/backup-restore.ts upload` counts as scheduled. A job never rewrites or deletes a kept backup.

## Ops

Home's mailsort tile reports `backup_age_seconds` and `last_backup_at`, and two app-only signals: `backup_stale`
(critical: no complete backup, scheduled or manual, for 3 days; before the first, 3 days after the first try) and
`backup_failed` (warning: the last job failed). The status names the capability `op_catalog`: Home may start
`backup_now`.

The owner reads the same facts at `GET /api/v1/backupStatus` (common.backup.v1's BackupService, beside the v2 API):
the job's `state`, `last_backup_time` and `last_backup`, the second copy and the last restore (step 5 below).

## Second copy

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`mailsort`, `mailsort-copies`; the shared `@ziyixi/backup-copy`), so a loss of the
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
   has read it.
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
   `BACKUP_NOT_FOUND` (no complete backup by that name, none, or no bucket), `BACKUP_UNSUPPORTED` (another format, or a
   table or column this release does not have), `RESTORE_RUNNING` (another backup is being restored; the same one answers
   its progress). It is an
   ordinary owner mutation: Access, the same-origin check and the CSRF header apply.
5. Watch it with `await (await fetch('/api/v1/backupStatus')).json()`: its `restore`. The object loads the parts in steps
   a second apart, checking each part's SHA-256 and row count and reading its rows back. Until it succeeds every other
   mutation answers `RESTORE_RUNNING`, and neither the pipeline nor the backup runs.
6. When `restore.state` is `succeeded`, `restore.tables` is the verification: every table's rows counted in the store
   (`restored_row_count`) against the manifest (`expected_row_count`). A new backup of the store runs at once and Home
   shows its age. Check the UI's queues and settings.

A failed restore shows `restore.state: "failed"` and an `error_code` (`part_missing`, `part_hash_mismatch`,
`insert_failed`, ...); mutations stay refused. Fix the cause (step 3 puts back a damaged backup) and run step 4 again: it
goes on from the part it stopped at. After `verification_failed`, start again from step 2 with another name.

### A backup of the former layout

`mailsort-backup-v1` backups end with the release of December 2026, and the last of them leaves the bucket 30 backups
later. Two commits restore them, both on this machine. `42146c912f73539b3708b064ab940fa9b0918913` has the code of the last release
that wrote them: it loads the backup into a local store. `60bac51520e7aa426fa5bd33e560cc54f14194e8` opens that store and writes a
backup in today's layout, which is then restored as above. Nothing reaches Gmail: both Workers run with the synthetic
values of `.dev.vars.example`.

1. Check the old release out outside the repository and fetch the backup with its own tool:
   ```sh
   git worktree add --detach "$PRIV/old" 42146c912f73539b3708b064ab940fa9b0918913
   cd "$PRIV/old" && pnpm install --frozen-lockfile && cd mailsort
   node tools/backup-restore.ts download --backup backups/<job start>/ --out "$PRIV/v1" --remote
   node tools/backup-restore.ts upload --in "$PRIV/v1" --bucket mailsort-backups --local --persist-to "$PRIV/store"
   ```
2. In `$PRIV/old/mailsort`, add `&& !row.name.startsWith('__')` to the filter of `storeTables` (`worker/src/backup.ts`):
   the old code takes the table `wrangler dev` keeps in the object for the owner's records. Copy `.dev.vars.example` to
   `.dev.vars` without its line `DEV_MANUAL_ALARMS`. Start the old release from `worker/` and restore:
   ```sh
   npm run dev -- --persist-to "$PRIV/store"
   curl -X POST http://127.0.0.1:8795/api/v1/backupStatus:restoreBackup -H 'Origin: http://127.0.0.1:8795' \
     -H 'Content-Type: application/json' -H 'X-CSRF-Token: 1' \
     -d '{"name":"backupStatus","backup":"backups/<job start>/"}'
   ```
   Stop it once `http://127.0.0.1:8795/api/v1/backupStatus` shows `restore.state` `succeeded`.
3. Check `60bac51520e7aa426fa5bd33e560cc54f14194e8` out in the same way as `$PRIV/between`. With the same `.dev.vars`,
   start it on the same store with the same command and open that address once more: it answers a new `last_backup`
   within a minute. Stop it and fetch that backup, with the tool of this checkout:
   ```sh
   node tools/backup-restore.ts download --out "$PRIV/restore" --local --persist-to "$PRIV/store"
   ```
4. Go on with steps 2 to 6 above: `$PRIV/restore` is the backup to upload. Then remove both worktrees with
   `git worktree remove --force`.

### What the restored state does, and does not

- Nothing is sent to Gmail again. A ledger intent in flight in the backup (`intended`) fails with `last_code`
  `restored`, its decision only recorded; an undo in flight (`undo_intended`) leaves its write `applied`. An unfinished
  explicit unread batch ends: the mail it still waited for is skipped; start a new batch if wanted.
- Intake resumes from the mailbox's current state: the Gmail history cursor is dropped, so the next pass starts history
  there, and label changes made since the backup are never read as the owner's feedback. Mail that arrived since is
  picked up by the ordinary bounded catch-up of recent unclassified Inbox mail (48 hours); older mail stays as it is.
- Writes the former object made after the backup are not in the restored ledger, so the app cannot undo them; the
  labels stay in Gmail. Recorded Claude usage, mode, limits and prompts come back as they were backed up.

## Restore drill

Once a month the object restores its newest complete backup with this same restore into a scratch object of its class,
`restore-drill-own`, which the Worker never addresses: every check, and the restored state's safety above on real rows.
The scratch's own Alarm runs only the restore's steps; its end, passed or failed, empties it and keeps only the outcome, so
it never runs a pass or a backup. The main object reads that outcome back every 5 minutes and keeps the drill's record under
the key-value key `own_restore_drill`, which no backup holds. A drill repeats after 30 days, a failed one after a day; one
still running after 6 hours fails `drill_timeout`. Ops reports `restore_drill_age_hours` once one passed and the warnings
`restore_drill_failed` (its code as a metric) and `restore_drill_stale` (no passed drill for 35 days), as `app.toml`
declares (`[platform.restore_drill] by = "self"`).

## Rehearse locally

`worker/test/runtime/backup.test.ts` runs the whole path in workerd: a populated object backs itself up from its alarm
into a local R2 bucket, a second, empty one restores it through the owner API, and every table matches row for row and value
for value (its SQLite type included), with the schema; then the pipeline resumes without a Gmail write. It also covers a
damaged part, in-flight writes, the Ops view, two monthly drills in a row and this tool's download with wrangler.
`runtime/ops.test.ts` runs `backup_now` through the `Ops` entrypoint, and `cpu.test.ts` measures the heaviest backup and
restore steps and Home's calls. The job, the restore and the drill themselves are tested in `packages/backup-kit`, the tool
in `tools/backup-restore`. The same commands work on a local bucket with `--local --persist-to <dir>` in place of
`--remote`.

The committed synthetic build/test path is `bazel test //mailsort:check`. Runtime backup/restore tests and tool checks are selected as leaves from that facade; remote recovery commands above are separate authorized operator work.

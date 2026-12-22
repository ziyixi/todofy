# Backup and restore

The `SubscriptionStore` object's SQLite holds the only copy of the Work memory, the event subscriptions (callback
URL and signing secret included), the source cursors, the frozen deliveries and the request receipts. The store backs
itself up every day into its own private R2 bucket `personal-mcp-backups`, all but the push path (the subscriptions and
their deliveries), and a restore loads a backup into a new, empty store from inside the object; a client subscribes
again afterwards.

## What the daily backup holds

The object's Alarm runs the backup (`worker/src/backup.ts`, on `packages/backup-kit`'s shared `sqlBackup` job, which
Home and Storage run too) daily at 05:23 UTC, and at once when the object has no
backup state yet: right after the release that bound the bucket, and right after a restore. Home's status call arms
the Alarm when a backup is due, so a quiet store gets its first backup within Home's next tick. There is no cron,
secret, service or binding to another app; "Infra apply" created the bucket (`infra/storage.tf`).

- **Everything the store keeps but the push path.** Every table: `test_events`, `step_batches`, `own_changes`,
  `event_sources`, `work`, `work_entries`, `work_links`, `op_runs` (the operation run ledger, below), the private
  action and newsletter tables, the scheduled runs' reports `run_reports`, the assistant's schedule registry
  (`scheduled_tasks`, `scheduled_runs`, `task_texts`), which assistant is in charge (`assistant_terms`) and the owner's
  agreements (`agreements`, `agreement_versions`, `agreement_reviews`), with each row's rowid; and every KV key (`last_tool_at`, `last_subscription_at`,
  `last_subscription_request`). A table added later is backed up without a change to the backup. A refused operation
  run is a row too, but no data: it never makes a store non-empty. Left out: the push path's `subscriptions` (each
  callback URL and signing secret) and `deliveries` (the bodies frozen for them), which a restore leaves empty (see
  [after a restore](#after-a-restore-subscriptions-and-reports)); and, because a restore rebuilds them or they are not
  the app's data, `delivery_totals` (counts of deliveries by state), `assistant_clients` (which clients reached which
  connection: each one's next call writes it again),
  `sqlite_sequence` (SQLite's own; the restore sets the `work_entries` sequence, see below), Cloudflare's `_cf_*`
  tables, and the KV keys `backup`, `restore` and `verify` (this job's, a restore's and a verification's own state),
  `second_copy` (below), `own_restore_drill` (the [restore drill](#restore-drill)'s record) and `guard` (Home's shed,
  which ops-v1 keeps out of backups). The Alarm is not data: a
  restored store sets its own.
- **Layout.** Each job writes under its own prefix, named after the second it started:
  `backups/<job start>/tables/<table>/<n>.ndjson.gz` (one JSON array per row: rowid, then the columns; a blob as
  `{"blob": "<base64>"}`), `backups/<job start>/kv/<n>.ndjson.gz` (one `[key, value]` per line), then
  `backups/<job start>/manifest.json` (format `personal-mcp-backup-v1`: the schema version, `trigger` (`scheduled` or
  `manual`, also the manifest object's R2 metadata), each table's CREATE statement, columns, planned max rowid and, for
  `work_entries`, its AUTOINCREMENT sequence, and each part's rows, bytes and SHA-256), then `latest.json`, which
  names the new backup, manual or scheduled. A prefix without a manifest is incomplete.
- **Bounded steps.** One step per Alarm, a second apart. The first step fixes every table's max rowid; each step reads
  the KV keys and the tables, fewest rows first, up to 4 MiB of rows, without awaiting in between, and then stores one
  part per table it read. A store that fits one step is one consistent snapshot. A larger one adds the rest of its
  biggest table (`work_entries`) in later steps: rows added after the first step are left out, and a row
  changed between steps is saved as it is when its step reads it. The small tables that move a row to a new rowid when
  they replace it (`own_changes`, `work_links`, `event_sources`) and `work` come first, so they are read whole in the
  first step while they fit in it (thousands of Works). A cursor moves only after its part is stored, so a failed step
  repeats from there. Three failed steps in a row fail the job, which starts again an hour later (three times), then
  at the next 05:23.
- **Retention in code.** After each new backup, the newest 30 complete scheduled backups stay, and beside them the
  newest complete manual one; older ones, and every incomplete prefix older than the new one, are deleted. A job never rewrites a complete backup and never touches another
  backup's objects. One listing of `backups/` finds the complete and incomplete prefixes, so the cleanup costs a few R2
  calls however many backups there are. A store without rows (a new object waiting for its restore) writes no backup, so `latest.json`
  keeps naming real data. There is no R2 lifecycle rule: a stopped job never ages out the last good copies.
- **Ops.** Home's Personal MCP tile shows `backup_age_seconds` and `last_backup_at`, and raises `backup_stale`
  (critical: no complete backup for 3 days, counted from the first job while there is none) and `backup_failed`
  (warning: the last job failed).

## A backup now (`backup_now`)

Home can ask for a backup at once through the `Ops` entrypoint: the ops.catalog.v1 operation `backup_now`
(`worker/src/op-runs.ts`, declared in `app.toml`). It starts the daily job's own steps now, marked manual, and
answers a run Home reads later: `queued` until the first step plans the tables, `running`, then `succeeded` with the
backup's `rows`, `parts` and `bytes`, or `failed` (`storage_error` after three failed steps in a row).

- **Nothing pauses.** Tool calls, subscriptions and deliveries go on; each step holds the object only for its
  synchronous read. A scheduled job that falls due meanwhile waits for it and starts once it ends.
- **Kept apart.** A manual backup never takes one of the 30 scheduled places: only the newest manual backup is kept
  beside them. It leaves the daily schedule where it was (the next 05:23, or a failed job's retry), and sets the
  outcome as any job does: a complete one is the last backup (`backup_stale` and `backup_failed` clear), a failed one
  is `backup_failed`. A copy uploaded with the tool loses the manual metadata and counts as a scheduled backup there.
- **Refusals,** checked in this order (the run is `refused` with the code, and never started): `invalid_argument`
  (a target or an until), `backup_unconfigured` (no `BACKUPS` bucket: the deployment's only backup switch),
  `store_empty` (a new object: no job backs it up), `daily_cap` (a run already started this UTC day, a failed one
  included), `busy` (another job runs), `recent_backup` (a complete backup finished within 20 hours, as for Mail
  Hero: shorter than a day, so a day whose scheduled backup failed can always have one).
- **The run ledger.** `op_runs` in the store's SQLite, idempotent per `run_id`: a started run is kept 30 days, a
  refused one a day, at most 1,000 of each. Runs carry codes, timestamps, counts and ids only.

The bucket holds Work memory: keep it private, and keep downloads outside the repository.

## Verification (`backup_verify`)

Home's operation `backup_verify` (`app.toml`, `worker/src/backup-verify.ts`) checks that the newest complete backup
still reads back as its manifest says, without restoring it. It runs in the store, so no content leaves Personal MCP,
and it creates and deletes nothing. Its steps and bounds are `packages/backup-kit`'s, which Home and Tasks run too:

- The run fixes the backup it checks when it starts (the one `latest.json` names). The store's Alarm then takes a step
  a second apart, never while a backup job runs: each step reads the manifest and at most 20 parts (16 MiB) of its
  tables and its KV keys, and checks that each part exists, has the manifest's size and SHA-256, and gunzips to its
  row count. A manifest of more than 10,000 parts is not checked part by part (`too_many_parts`). A failed read is
  tried again a minute later; three in a row end the run `storage_error`.
- Every part is checked, even after a problem. The run ends `succeeded` with the counters `parts`, `rows`, `bytes` and
  `failed_parts`, or `failed` with the first problem found and the same counters: `manifest_missing`,
  `manifest_invalid`, `too_many_parts`, `part_missing`, `sha256_mismatch`, `rows_mismatch`, `storage_error`, or
  `backup_unconfigured`.
- It is refused with `invalid_argument` for a target or an until, `backup_unconfigured` without the bucket,
  `backup_missing` before the first complete backup, `daily_cap` once a run started this UTC day, and `busy` while a
  backup job or another verification runs. While it runs, `backup_now` is refused `busy` too: a manual backup's cleanup
  could delete the manual backup it checks. While a restore is unfinished it answers `unavailable`, as every run does.
- Home's status then reports `backup_verify_at_ms`, `backup_verify_ok` (1 or 0) and `backup_verify_backup_at_ms` (when
  the checked backup completed, as `last_backup_at` reported it), and while the last verification failed the warning
  `backup_verify_failed`, whose metrics count each problem by its code. Its state is the KV key `verify`, which no
  backup holds and no restore writes.

A passed verification shows that the backup's parts are intact and complete, not that a restore succeeds: rehearse
that as below.

## Second copy

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`personal-mcp`, `personal-mcp-copies`; `worker/src/second-copy.ts`, the shared `@ziyixi/backup-copy`), so a loss of the
account's R2 leaves a copy elsewhere ([second copies](../../docs/backup-second-copies.md)):

- After a backup completes, the store's Alarm copies it a second apart, never while a backup job runs or a restore is
  unfinished: each step at most 10 objects or 32 MiB, the tables' parts and then the KV keys' in the manifest's order,
  and the manifest last, each under its key in `personal-mcp-backups`. A copy is complete only once its manifest is
  there. Storage is create-only: a key already there with the same content is taken as copied, one with other
  content ends the copy `copy_conflict` and is never overwritten. A failed step is tried again a minute later from the
  object it stopped at, reading that object's metadata first; three in a row end the copy `storage_error`, and a copy
  that ended failed is tried again from there an hour later, three times for a backup.
- The status's `second_copy` is `not_configured` (no binding), `waiting`, `copying`, `ok` or `failed` with its code.
  Home's status reports `second_copy_at_ms` and `second_copy_backup_at_ms` once a copy completed, and the warnings
  `second_copy_failed` (its code counted) and `second_copy_stale` (no copy of a backup from the last three days).
  Without the binding nothing is copied or reported. Its state is the KV key `second_copy`, which no backup holds and
  no restore writes; a restore never reads the copy.
- **New account.** Before its first copy the object checks the namespace (the package's
  [pull-back](../../packages/backup-copy/README.md#pull-back), state key `second_copy_pull`, kept out of backups
  like the copy's): when the bucket lacks the newest complete copy, as a new account's empty bucket does, it puts
  that copy back under the same keys, the manifest last, and points `latest.json` at it when the bucket has
  none, so the restore below finds it. Until Storage has restored itself and is connected to Dropbox it tries again every hour
  and `second_copy_failed` names what it waits for. On an account that has its bucket the check is one listing and ends
  `present`. Storage's [rolling retention](../../docs/backup-second-copies.md#rolling-retention) keeps the newest seven copies and the newest one a drill proved, and retires older ones into the namespace's trash for 14 days; for an older copy, download its `backups/<job start>/` into a bucket and restore as below.

## Restore drill

Once a month the store restores its newest complete backup with the same restore (`worker/src/restore.ts`, the shared
`sqlRestore` of `packages/backup-kit`) into a scratch object of its own class, `restore-drill-own`, so a broken restore
shows long before a real one is needed. The store's Alarm (never while a restore is unfinished) starts the drill in
the scratch; the scratch's own Alarm loads and reads back the backup a step at a time, checks every table and the KV keys
against the manifest, then empties itself, keeping only the outcome. The store reads that
outcome back every 5 minutes while it runs and keeps the drill's record under the KV key `own_restore_drill`, which no
backup holds.

- The first drill starts after the first complete backup; a passed drill repeats 30 days later, a failed one (or a start
  the scratch refused) a day later. A drill still running after 6 hours fails `drill_timeout`; a scratch that cannot be
  reached is tried again 5 minutes later and never counts as a failed drill.
- Home's status reports `restore_drill_age_hours` once a drill passed, and the warnings `restore_drill_failed` (the newest
  drill failed; its code is the metric, such as `backup_not_found`, `part_missing` or `verification_failed`) and
  `restore_drill_stale` (no passed drill for 35 days, counted from the first drill while none has passed).
- The scratch is never routed to: it answers only the store's two drill calls, and refuses them on any other object.
  Nothing is sent and no other app is called: the drill reads `BACKUPS` only. Storage's monthly drill keeps reading the
  second copy in Dropbox as before.

## A recent mistake

Cloudflare keeps 30 days of point-in-time history for SQLite Durable Objects, but only the object itself can use it
(`getBookmarkForTime`, `onNextSessionRestoreBookmark`). Personal MCP has no call for it: a rewind in place would take
the subscriptions' cursors and the Work report sequence back with it, without the restore's re-baseline below, and
local workerd cannot rehearse it. Restore the newest backup from before the mistake into a new object instead; the
old object keeps its data for comparison.

## Restore

A restore runs inside the object (`worker/src/restore.ts`, on the apps' shared `sqlRestore` in
[`@ziyixi/backup-kit`](../../packages/backup-kit/README.md)), from its own `BACKUPS` bucket, and only into an empty
store; operation runs Ops refused there (`store_empty`) are no data, and the start deletes them. The owner starts it with one call; the object then loads the backup in steps a second apart, each up to 4 MiB of
rows from at most 20 parts. Every part is read, checked against the manifest's SHA-256 and row count, inserted with its rowids, read back and
compared byte for byte, and the cursor moves, in one transaction: a failed step repeats the part without duplicates.
Three failed steps in a row fail the restore; the same call resumes it. Until it is done the store answers every
`/mcp` request with 503 `restore_unfinished`, runs neither its event sources, deliveries nor backup, Ops answers no
operation run (`unavailable`: a run recorded meanwhile would be a row the verification does not expect), and Home
shows the app in maintenance (`maintenance_mode`, critical). Its last step writes the verification (each table's rows and
the KV keys against the manifest) to the status, marks every event
source `restored`, and lets the store back itself up at once.

### The owner call

`GET /owner/restore` answers the backup's state and the restore's (`phase`, `parts`, `error_code`,
`verification`). `POST /owner/restore` with `{"backup": "backups/<job start>/"}` starts a restore, or resumes an
unfinished one of the same backup. Both sit behind the existing Access application for `mcp.ziyixi.science` and the
object's own checks for `/mcp`: the Access assertion of the owner, and a refused foreign `Origin`; a POST must be
JSON. There is no other secret. It answers 409 `store_not_empty` for a store with rows, 409 `restore_unfinished`
for another backup while one is unfinished, 404 `backup_not_found` for a prefix without a manifest, and 422
`backup_schema_unsupported` for a backup with a table or column this release does not have.

### Step by step

`PRIV` is a private directory outside the repository, for example
an owner-controlled isolated recovery location. Its files hold Work memory; delete them
afterwards.

1. From `personal-mcp/`, download the newest backup and check it (`--backup backups/<job start>/` picks an older
   one; the R2 dashboard lists the prefixes). The first line names the backup:
   ```sh
   node tools/backup-restore.ts download --out "$PRIV/restore" --remote
   node tools/backup-restore.ts verify --in "$PRIV/restore"
   ```
2. Point the app at an empty store.
   - **Same account** (the store's data was lost or damaged): set `STORE_OBJECT` in `worker/src/env.ts` to a new
     name, for example `owner-2`, and release it through main Actions like any change. The Worker and Home's Ops now
     reach the new object, which is empty; the old object stops its Alarm the next time it fires and keeps its data.
     To go back, release the old name again.
   - **New account or namespace** (after a disaster): the rebuild's release creates the Worker and its namespace, so
     the `STORE_OBJECT` object is empty. "Infra apply" creates the bucket; put the downloaded backup into it, parts
     first and the manifest last (the tool refuses a bucket that already holds that backup):
     ```sh
     node tools/backup-restore.ts upload --in "$PRIV/restore" --remote
     ```
3. Right after that release, start the restore with the backup the download named:
   ```sh
   cloudflared access login https://mcp.ziyixi.science
   cloudflared access curl https://mcp.ziyixi.science/owner/restore -X POST \
     -H 'content-type: application/json' --data '{"backup":"backups/<job start>/"}'
   ```
   (Or, signed in to `https://mcp.ziyixi.science` in a browser, the same `fetch` from that page's console.) A 409
   `store_not_empty` means an assistant wrote to the new store first: choose another name in step 2 and release again.
4. Read the state until `phase` is `done`:
   ```sh
   cloudflared access curl https://mcp.ziyixi.science/owner/restore
   ```
   Every `verification` entry has `ok: true` and `restored` equal to `expected`. On `failed`, `error_code` says why
   (`part_missing`, `part_hash_mismatch`, `insert_failed`, ...); fix the cause and repeat step 3's POST to resume. A
   failed `verification_failed` cannot resume: start again from step 2 with another new name. Workers Free allows
   100,000 Durable Object rows written a day, and a Work entry also writes index rows: a store larger than
   that stops at the limit (`insert_failed` or `storage_error`), and the same POST the next day resumes it where it
   stopped.
5. Afterwards, the assistant calls the same tools; its connection and Access OAuth are unchanged. Ask it to read
   `work_context` and `work_get` again before it checkpoints, subscribe again to the events a client wants (below),
   and check `connection_status` and Home: a new backup of the restored store appears within a minute.

### After a restore: subscriptions and reports

- A restore leaves the subscriptions and their deliveries empty, even from an older backup that holds them: a client
  subscribes again (`events/subscribe`) to each event it wants, and gets nothing until it does. A business source
  (`task.changed`, `task.must_start`, `mail.ready`, `service.attention`) takes a new baseline from current state when
  it is subscribed again: a cursor behind or ahead of its source is never read, and nothing between the backup and the
  restore is replayed. Must-start revisions move past any the lost store could have used, so a new event never
  reuses an earlier event's ID.
- The Work Watch source reads on from its restored cursor. Watch events after the backup become the same reports
  (`watch:<sequence>`) the lost store made; report IDs the restored store already holds are not repeated. If Watch no
  longer has those events, or refuses the cursor because Watch itself was restored behind it, each open Work with a
  Watch gets one `blocked` gap report and the cursor starts again from now, as after an expired cursor.
- New Work entries are numbered a million past the backup's sequence, and every Work's etag moves a million up. A Work
  notice's event ID holds its entry's number, and the lost store went on numbering after the backup, so a report the
  restored store makes never reuses an event ID an assistant already received for another report; an etag an assistant kept from the
  lost store never matches, so its checkpoint is refused until it reads the Work again.
- No delivery pending when the backup ran is sent again. A new `work.attention` subscription gets each open Work's
  newest unhandled report, as any new subscription does.
- The operation run ledger is the backup's. A `backup_now` run that was still running when the backup read the
  ledger (a manual backup's own run) reads `failed` with `run_lost`: the restored store cannot know how it ended.

### What a restore does not cover

- Anything after the backup: Work records, reports and checkpoints written since are gone. The assistant must read the Work
  again before it checkpoints; a stale etag is refused.
- Business notifications between the backup and the restore (see above); the assistant reads current facts through the tools.
- Business data, which stays in Tasks, Todofy, Recall, Watch and Home and their own backups.
- The ChatGPT connection, Access OAuth and secrets: Access and ChatGPT hold the connection; a new account needs the
  Access application from `infra/` and the Worker secrets from the normal release, then the existing App reconnected.

## Rehearse locally

`worker/test/runtime/restore.test.ts` runs this page in workerd: a store filled through MCP gets its first backup from
Home's status, the tool downloads, verifies and uploads it with wrangler (`--local --persist-to <dir>` in place of
`--remote`), and the owner call restores it into a new environment, which then serves the same Work, re-baselines its
business source and replays the Watch feed. `worker/test/runtime/backup.test.ts` restores a larger synthetic store and
compares every table and KV key row for row, and covers the step budgets, failed steps, a failed job, a resumed
restore, retention, Ops, the restore drill in its scratch object and a retired object. `bazel test //personal-mcp/tools:check` covers the tool.

The committed synthetic build/test path is `bazel test //personal-mcp:check`. Runtime backup/restore tests and tool checks are selected as leaves from that facade; remote recovery commands above are separate authorized operator work.

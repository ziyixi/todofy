# Backup and restore

HomeState (object `home-v1`) holds Home's own state in SQLite: the cached observations, the guard's acknowledgements,
the canary runs, the reminder occurrences and their sequence, the website sync receipts, and the incident inbox's items
and audit. It backs itself up every day into its own private R2 bucket `home-backups` (binding `BACKUPS`), copies
the newest backup into Dropbox ([below](#second-copy)), and a restore loads a backup into a new, empty HomeState from
inside the object. Format and rules are Personal MCP's ([its backup](../../personal-mcp/docs/backup.md)); the job
itself, its check and its second copy are [`@ziyixi/backup-kit`](../../packages/backup-kit/README.md)'s `sqlBackup` and
`backupHost`, which other apps run too, and `worker/src/backup.ts` holds what is Home's (format, excluded tables, schedule).

## What the daily backup holds

HomeState's Alarm runs the backup (`worker/src/backup.ts`) daily at 05:47 UTC (its `[[jobs]]` row in
`app.toml`; [docs/jobs.md](../../docs/jobs.md)), and at once in an object that never ran it and after a restore. The Alarm arms itself for the next step or the
next day; a cron tick arms a lost one, so the first backup follows the first tick after that release. The Alarm runs
through the same serialized chain as ticks and owner writes, so a step never interleaves with them. Only the Alarm and
the owner's RestoreBackup call R2 (RestoreBackup reads `latest.json` and the manifest); a tick never does, so its
outbound calls are unchanged. There is no cron of its own and no secret; the backup's one binding to another app is
Storage's `BackupObjects`, for the second copy. "Infra apply" creates the bucket (`infra/storage.tf`).

- **Every table.** `state`, `guard_applied`, `canary_runs`, `website_sync_requests`, `item_since`,
  `attention_occurrences`, `ops_items`, `ops_audit`, the guardrails' `ops_rounds`, `ops_runs`, `ops_requests` and
  `ops_fix_locks`, the usage history's `usage_days` and `usage_windows` ([usage history](design.md#20-usage-history)) and
  the status history's `status_days` ([status history](design.md#21-status-history)), with each row's rowid (schema
  version 7; a version-1 backup restores with the inbox empty, a version-2 one with the guardrails' tables empty, one
  before version 6 with no usage history, which starts again from the next day, and one before version 7 with no status
  history). A table added later is backed up without a change to the backup;
  `EXCLUDED_TABLES` in `backup.ts` names the tables a backup leaves out: the guardrails' one-time decision tokens
  (`ops_tokens`), which a restore must not bring back; the private key Home signs the VPS operations method with
  (`platform_ops_key`); and the owner's passkeys, `passkeys` and `passkey_challenges`
  ([passkeys](design.md#18-passkeys)), so that a restore of an older backup never brings back a passkey the owner
  removed after it; none of them makes a store non-empty. Left out as well: SQLite's own tables and Cloudflare's
  `_cf_*` tables, among them the KV, which holds only this job's, a verification's, the second copy's and a restore's
  own state. The Alarm is not data: a restored store sets its own.
- **Layout.** Each job writes under its own prefix, named after the second it started:
  `backups/<job start>/tables/<table>/<n>.ndjson.gz` (one JSON array per row: rowid, then the columns; a blob as
  `{"blob": "<base64>"}`), then `backups/<job start>/manifest.json` (format `home-backup-v1`: the schema version, each
  table's CREATE statement, columns, planned max rowid and AUTOINCREMENT sequence, and each part's rows, bytes and
  SHA-256), then `latest.json`, which names the new backup. A prefix without a manifest is incomplete.
- **Bounded steps.** One step per Alarm, a second apart. The first step fixes every table's max rowid; each step reads
  the tables, fewest rows first, up to 4 MiB of rows, without awaiting in between, and then stores one part per table
  it read. Home's tables fit one step today, so a backup is one consistent snapshot. A cursor moves only after its part
  is stored, so a failed step repeats from there. Three failed steps in a row fail the try; the next one starts over an
  hour later, until the next day's backup takes its place.
- **Retention in code.** After each new backup the newest 30 complete backups stay; older ones, and every incomplete
  prefix older than the new one, are deleted, with one listing and a few deletes. A store without rows (a new object
  waiting for its restore) writes no backup, so `latest.json` keeps naming real data. There is no R2 lifecycle rule.
- **Home's own conditions.** Source `dashboard`, like `tick_stale`: `backup_stale` (critical: no complete backup for
  3 days, counted from the first job while there is none) and `backup_failed` (warning: from a failed job until a job
  completes, through the retry jobs too, so a retry does not close the reminder and open a new one). They reach the
  attention strip, Home's digest items and the personal MCP's attention read. `GET /api/v1/backupStatus`
  (GetBackupStatus of common.backup.v1's BackupService, which every app with its own backup serves alike;
  proto/README.md) answers the job's `state`, the last complete backup, its second copy, the newest verification and
  the last restore. There is no request-a-backup call: the Alarm retries by itself.

The bucket holds Home's observations and receipts: codes, counts and times, no business content. Keep it private and
keep downloads outside the repository.

## Verification (`backup_verify`)

The check that the newest complete backup still reads back as its manifest says, without restoring it, in HomeState: no
content leaves Home, and it creates and deletes nothing. It is Home's own operation `backup_verify` (T1, idempotent, once
a UTC day), declared in `dashboard/app.toml` (method `home`): Home's operation queue starts it and reads its run on later
Alarms, as its other own operations (`worker/src/backup-verify.ts`; [design](design.md) §15). The check, its steps and its
bounds are `packages/backup-kit`'s, the same in every app.

- A run fixes the backup it checks when it starts (the one `latest.json` names). The Alarm then takes a step a second
  apart, in place of the queue's step and never while a backup job or a restore runs: each step reads the manifest
  and at most 20 parts (16 MiB), and checks that each part exists, has the manifest's size and SHA-256, and gunzips to
  its row count. A manifest of more than 10,000 parts is not checked part by part (`too_many_parts`). A failed read is
  tried again a minute later; three in a row end the run `storage_error`.
- Every part is checked, even after a problem. The run ends `succeeded` with the counters `parts`, `rows`, `bytes` and
  `failed_parts`, or `failed` with the first problem found and the same counters: `manifest_missing`,
  `manifest_invalid`, `too_many_parts`, `part_missing`, `sha256_mismatch`, `rows_mismatch`, `storage_error`, or
  `backup_unconfigured`. A start is refused with `backup_unconfigured` without the bucket, `backup_missing` before the
  first complete backup, `daily_cap` once a run started this UTC day, and `busy` while a backup job, a restore or
  another verification runs.
- The last verification stays in HomeState's KV (`verify`; the backup holds SQL tables only). While it failed, Home
  raises its own condition `backup_verify_failed` (warning, source `dashboard`), whose metrics count each problem by
  its code, until a later verification passes.

A passed verification shows that the backup's parts are intact and complete, not that a restore succeeds: rehearse
that as below.

### Verification due

Once the private policy is approved, Home's tick adds its own inbox condition `backup_verify_due` (info; never on the
strip or an app's level; `worker/src/verify-due.ts`) for each app whose catalog declares `backup_verify` (Tasks,
Personal MCP and Home itself, under its source `dashboard`) when the app has a complete backup and its newest
verification ended 30 days ago or more, or there is none (metrics `has_verify`, `age_seconds`). It reads only what the
backup overview reads. A T1 rule of the private policy runs that app's `backup_verify` for it; the condition is gone at
the next tick after a verification ends, which recovers the item. A draft policy adds nothing.

## Second copy

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`home`, `home-copies`; Storage's `BACKUP_OBJECT_CALLERS` names the pair, and the namespace starts at tier A), so the
loss of the account's R2 leaves a copy elsewhere ([second copies](../../docs/backup-second-copies.md)), with the shared
[`@ziyixi/backup-copy`](../../packages/backup-copy/README.md).

- **What.** The backup as it is: the parts its manifest names, in its order, then the manifest, each under its key in
  the bucket (`backups/<job start>/...`). The tables a backup leaves out (`EXCLUDED_TABLES`: the guardrails' one-time
  tokens `ops_tokens`, the VPS operations signing key `platform_ops_key`, and the owner's `passkeys` and
  `passkey_challenges`) are in no copy, so none of them reaches Dropbox, and `latest.json` is not copied. A copy is
  complete only once its manifest is there.
- **When.** After a backup completes, the Alarm starts a copy job; its steps follow a second apart, each after a
  verification step due then and never in an invocation of the queue's. It waits while a
  backup job runs, and while a restore is unfinished the Alarm takes only the restore's step. The first tick after the
  release that bound it arms the Alarm for the copy of the newest backup there is.
- **Bounds.** A step creates at most 10 objects or 32 MiB of them, and makes at most 42 calls (R2 reads and
  `BackupObjects` calls); the tick calls neither. A copy of Home's tables is one or two steps.
- **Failures.** A key that holds the same bytes is taken as copied; one that holds other bytes ends the job
  `copy_conflict` and is never overwritten. A failed step is tried again a minute later from the object it stopped at,
  its metadata read first; three in a row end the job `storage_error`. A job that ended failed is tried again an hour
  later from where it stopped, three times at most for a backup; then the copy waits for the next backup.
- **Conditions.** Source `dashboard`: `second_copy_failed` (warning, the job's code counted, until a copy completes)
  and `second_copy_stale` (warning: the backup the newest complete copy holds completed more than 3 days ago, or no
  copy 3 days after the binding came). Without the binding nothing is copied and neither is raised. GetBackupStatus
  answers `second_copy` (its `state` `not_configured`, `waiting`, `copying`, `succeeded` or `failed`, when the newest
  copy completed and which backup it holds) and the newest `verification`.

- **New account.** Before its first copy the object checks the namespace (the package's
  [pull-back](../../packages/backup-copy/README.md#pull-back)): when the bucket lacks the newest complete copy, as a
  new account's empty bucket does, it puts that copy back under the same keys, the manifest last, and points
  `latest.json` at it when the bucket has none, so a restore that names no backup finds it. Until Storage has
  restored itself and is connected to Dropbox it tries again every hour, and `second_copy_failed` names what it waits
  for. Its steps keep the copy's bounds (at most 34 calls). On an account that has its bucket the check is one listing
  and ends `present`.

The copy's state is the KV key `second_copy`, and the check's `second_copy_pull`; no backup holds them and no restore
writes them. `BackupObjects` has no delete; Storage's [rolling retention](../../docs/backup-second-copies.md#rolling-retention) keeps the newest seven copies and the newest one a drill proved, and retires older ones into the namespace's trash for 14 days.

To restore from the copy after R2 is lost: download a `backups/<job start>/` prefix from the namespace (Storage's
console or its API), put its parts and then its manifest into the new bucket under the same keys, and name that
prefix in RestoreBackup (`{"backup": "backups/<job start>/"}`; there is no `latest.json` to restore the newest by).
The restore checks every part against the copied manifest's SHA-256 and rows, as below; nothing outside the copy
checks the manifest itself.

## The backup overview

`GET /api/v1/backupOverview` (GetBackupOverview) answers every backup Home can see, for the 备份 tab: one entry for
Home (`home`) and one for each app whose status Home reads (an ops-v1 app, or one whose public probe answers an
OpsStatus: `body: 'ops_v1'`), in the registry's order, each with its `backup` in the shape GetBackupStatus answers
(common.backup.v1's BackupStatus): its last complete backup, its second copy and its newest verification; 备份 gives
each of them a card. An app's come from its last stored status (contracts/ops-v1: `last_backup_at`, the counters
`second_copy_at_ms`, `second_copy_backup_at_ms`, `backup_verify_at_ms`, `backup_verify_ok` and
`backup_verify_backup_at_ms`, the warnings `second_copy_failed`, `second_copy_stale` and `backup_verify_failed`), with
the time Home read it; what an app does not report is left out, never guessed (its job `state` too: ops-v1 reports the
job as signals, which the pages read from the status). Home's is its own GetBackupStatus without the restore. It reads
one stored status per app and the KV and calls no app; it is refused while a restore is unfinished. 备份 and each app's
page show the copy (its time, or why there is none: 未配置, 等待复制, 正在复制, a failure's code in words, 过旧) and the
verification (已校验，未演练 or 校验未通过, with when) beside the last complete backup, and nothing for what is left
out.

## A recent mistake

Cloudflare keeps 30 days of point-in-time history for SQLite Durable Objects, but only the object itself can use it.
Home has no call for it: a rewind in place would take the attention sequence and the item numbers back with it,
without the restore's move past them (below). Restore the newest backup from before the mistake into a new object instead.

## Restore

A restore runs inside the object (`worker/src/restore.ts`, on the apps' shared `sqlRestore` in
[`@ziyixi/backup-kit`](../../packages/backup-kit/README.md)), from its own bucket, and only into an empty HomeState: no
row in any table a backup holds (a passkey registered on the new store does not count, and stays). The owner starts it with one call; the Alarm then loads the backup in steps a second
apart, each up to 4 MiB of rows from at most 20 parts. Every part is read, checked against the manifest's SHA-256 and
row count, inserted with its rowids, read back and compared, and the cursor moves, in one transaction: a failed step
repeats the part without duplicates. Three failed steps in a row fail the restore; the same call resumes it.

Until it is done, HomeState answers every other call `RESTORE_RUNNING`: the views, every owner write and the personal
MCP's private read. Its ticks do nothing but arm a lost Alarm. The last step writes the verification (each table's rows
against the manifest) to the status, keeps every AUTOINCREMENT sequence at least at the backup's, moves the attention
sequence and the item numbers past the backup's (below), and lets the store back itself up at once.

### The owner call

`POST /api/v1/backupStatus:restoreBackup` (RestoreBackup) with `{"backup": ""}` restores the newest complete backup
(`latest.json`); `{"backup": "backups/<job start>/"}` names one. Repeating it resumes an unfinished restore of the same
backup. It is an owner write like every other: Access, the exact Origin, `X-CSRF-Token: 1` and a JSON body. It answers
the backup status, or one of common.backup.v1's reasons: `STORE_NOT_EMPTY` (a store with rows), `RESTORE_RUNNING`
(another backup while one is unfinished), `BACKUP_NOT_FOUND` (no complete backup by that name, none yet, or no bucket)
and `BACKUP_UNSUPPORTED` (a format, schema version, table or column this release does not have).

### Step by step

1. Point Home at an empty store.
   - **Same account** (HomeState's data was lost or damaged): set `HOME_OBJECT` in `worker/src/state.ts` to a new name,
     for example `home-v2`, and release it through main Actions like any change. The Worker now reaches the new,
     empty object; the old one keeps its data and stops its Alarm the next time it fires.
   - **New account** (after a disaster): the rebuild's release creates the Worker and its namespace; "Infra apply"
     creates the bucket. Copy the backup's objects into it (for example with `wrangler r2 object get` and `put`), the
     parts first and `manifest.json` and `latest.json` last; or leave it to the [check above](#second-copy), which puts
     the newest copy there within an hour of Storage's Dropbox connection. This Home has filled its store by then, and
     `latest.json` names its own backup once it made one: release a new `HOME_OBJECT` name too, and name the copy's
     `backups/<job start>/` in step 2.

   Keep Home's pages closed until step 2: reading a view of an empty store records reminder occurrences, and the next
   half-hour tick fills it. A `STORE_NOT_EMPTY` answer means that happened first: choose another name and release again.
2. Right after that release, start the restore:
   ```sh
   cloudflared access login https://home.ziyixi.science
   cloudflared access curl https://home.ziyixi.science/api/v1/backupStatus:restoreBackup -X POST \
     -H 'origin: https://home.ziyixi.science' -H 'x-csrf-token: 1' -H 'content-type: application/json' --data '{"backup":""}'
   ```
3. Read the status until `restore.state` is `succeeded`:
   ```sh
   cloudflared access curl https://home.ziyixi.science/api/v1/backupStatus
   ```
   Every `restore.tables` entry has `restored_row_count` equal to `expected_row_count` (both left out for an empty
   table). On `failed`, `error_code` says
   why (`part_missing`, `part_hash_mismatch`, `insert_failed`, ...); fix the cause and repeat step 2 to resume it. A
   failed `verification_failed` cannot resume: start again from step 1 with another new name.
4. Reload every Home tab, then check that the next tick ran and the status shows a new backup of the restored store.
   On 用量, check the quota plan and every guard override: they are as they were at the backup (below).
5. The restored store has no passkeys: open a registration window (`DASHBOARD_PASSKEY_REGISTRATION_UNTIL`,
   [setup](setup.md#2-authentication-and-publication-inputs)), release Home, register on Home (应用 › 个人控制台, 通行密钥; the
   first needs no proof, a second is proved by the first), then close the window. Until then every Home-only action is
   refused.

### After a restore: five hazards

- **Website sync receipts.** `website_sync_requests` holds a permanent receipt per request ID, so a repeated request
  never dispatches the website sync twice. The restore keeps the backup's receipts, but the receipts of requests made
  after the backup are gone: a tab that still holds such a request and repeats it (the UI retries a lost answer with the
  same ID) would dispatch a second time. That is why step 4 reloads every tab. Before requesting another sync, read the
  relay's last check on Home's pages: a request made after the backup may already have published.
- **The attention sequence.** The personal MCP reads new reminder occurrences above its saved cursor, and Home refuses
  a cursor ahead of its head. The lost store went on numbering occurrences after the backup, so a restored head would
  be behind that cursor and new occurrences would reuse numbers the MCP already saw. The restore therefore moves the head
  1,000,000 past every number the backup holds (its head and its rows): any saved cursor is below it, and the next read
  answers the open occurrences numbered after it. Occurrences that opened and closed between the backup and the restore
  are not replayed; the read was never an event history.
- **The item numbers.** The owner names inbox items by number (`M-<n>`), and the lost store may have opened items after
  the backup. The restore therefore moves the items' AUTOINCREMENT sequence 10,000 past the backup's (its sequence and
  its rows), even when the backup holds no item: a number the owner may have seen is never handed out again.
- **The operation queue.** The ledger (`ops_runs`) may hold runs the backup caught unfinished (queued, sent or
  running); the lost store may have sent or ended them after the backup. The restore ends each of them `lost`
  (`restored`), so the queue never continues one (design.md §15): one an app may still run is read on that app's own
  page, and the agent's next round sees it lost. A change lost before it was ever sent is no longer listed in effect.
- **The VPS signing key.** No backup holds it, so the restored store makes a new one on its first use, and the daemon
  refuses its requests (`signature_invalid`) until the owner installs the new public key: copy it from 应用 › 个人控制台
  (VPS 运维签名) into `PLATFORM_OPS_PUBLIC_KEYS` (and the private bootstrap input), remove the lost store's key, and
  restart `platform-runtime` ([setup](setup.md)).

Everything else comes back as it was at the backup: cached statuses and probes (the next tick reads them again), the
guard's last acknowledgements (the next tick sends a setGuard a producer needs), canary runs (one active at the backup
goes on under its frozen run ID, and the backup day's scheduled run, when it came after the backup, runs again under
the same `canary-YYYY-MM-DD`; Mail Hero is idempotent per run), the configuration check's progress, the owner API's
request log and reminder dispositions (a reminder closed after the backup shows again), and the inbox's items with
their states and its audit (a decision after the backup is gone; the next tick projects the current conditions). Two owner settings revert too:

- **Guard overrides** (`guard_override:<app>` in `state`): each app's override is the one it had at the backup, and a
  later change (a forced shed, or a clear that holds off the automatic shed) is gone. The next tick applies the
  backup's override again until it expires: a forced shed 24 hours after it was set, a clear at the next 00:00 UTC.
  Set the override again on 用量.
- **The quota plan** (`meta.quota_plan` and the billing anchor day): a switch after the backup is undone, so the guard
  and the digest judge usage by the older plan's allowances until the owner switches again.

### What a restore does not cover

- Anything after the backup: dispositions, receipts, guard overrides, the quota plan and observations written since
  are gone.
- The apps' own data, which stays in each app and its own backups.
- Access, the Worker secrets and the private catalogue, which the normal release supplies.
- The VPS signing key: a new one, whose public key goes onto the VPS again (above).
- The owner's passkeys, which the owner registers again (step 5).

## Restore drill

Once a month HomeState restores its newest complete backup with the same restore (`worker/src/restore.ts`, the shared
`sqlRestore` of `packages/backup-kit`) into a scratch object of its own class, `restore-drill-own`, so a broken restore
shows long before a real one is needed. The Alarm's drill call (after the backup, its verification and its second copy,
never with a restore unfinished) starts the drill in the scratch; the scratch's own Alarm loads and reads back the
backup a step at a time and checks every table's rows against the manifest, then empties itself, keeping only the
outcome. Home reads that outcome back every 5 minutes while it runs and keeps the drill's record in its KV
(`own_restore_drill`, not in its backups).

- The first drill starts after the first complete backup; a passed drill repeats 30 days later, a failed one (or a start
  the scratch refused) a day later, or at the first tick of a new release (`BUILD_SHA`), so a fix is proved when it
  ships. A drill still running after 6 hours fails `drill_timeout`; a scratch that cannot be reached is tried again 5
  minutes later and never counts as a failed drill.
- `restore_drill_failed` (warning, source `dashboard`): the newest drill failed; its code is the metric (a start's
  refusal such as `backup_not_found`, a step's failure such as `part_missing`, `verification_failed` or `drill_timeout`).
- `restore_drill_stale` (warning): no passed drill for 35 days, counted from the first drill while none has passed.
- The scratch answers only the drill's two calls (`drillStart`, `drillState`) and refuses every other call; Home's own
  object refuses those two. Nothing is sent and no other app is called: the drill reads `BACKUPS` only.
- The first drill (2026-12-10) found that a new store could not take production's backups (`backup_unsupported`):
  `canary_runs` there still has `canary_id`, unused since 2026-10-05, which every store made before then has and every
  backup of it names. A new store creates that column too (`worker/src/state-store.ts` SCHEMA), and a store made without
  it (from 2026-10-05, the drill's scratch among them: its tables outlive a drill, and CREATE TABLE IF NOT EXISTS adds no
  column) gets it at its next start (`migrateCanaryId`), so every backup restores into every new store; a column a store
  keeps must stay in SCHEMA for as long as a backup may hold it, and an existing store needs an ALTER for it.
- Storage's monthly drill keeps reading Home's second copy in Dropbox as before; this one checks Home's own restore.

## Rehearse locally

`worker/test/runtime/backup.test.ts` runs this page in workerd through the real Worker: a tick arms the Alarm, which
backs every table up to the local bucket; a restore into a store with rows is refused; the backup's objects restore into
an empty Home in another environment, which refuses other calls until it is done, verifies every table, moves its
attention sequence and its item numbers and backs itself up row for row; its monthly drill restores the newest backup
into the scratch object from the Alarm; and an object the Worker does not route to keeps its Alarm off.
`worker/test/backup.test.ts` covers what a backup holds and leaves out, `worker/test/restore.test.ts` a failed and
resumed restore, a failed verification, the refusals, the tick that arms the copy's next step and the drill's scratch
from start to the kept outcome, and `worker/test/backup-verify.test.ts` the runs of `backup_verify`.
`worker/test/runtime/second-copy.test.ts` copies a backup from the Alarm in workerd into a fake `BackupObjects`, and
`worker/test/backup-overview.test.ts` covers the overview's facts. The job, its retries and retention, the check and the
copy are tested with the shared packages. `bazel test //dashboard:check` runs them all; the remote commands above are separate, authorized operator work.

# Backup and restore

`WatchState` (the object `watch-v1`) holds the only copy of every watch, snapshot, change, event and task request, and
the private bucket `watch-evidence` holds the page texts and screenshots its snapshots name. The object backs both up
every day into its own private bucket `watch-backups` (binding `BACKUPS`), and restores a backup into an empty object
when the owner asks. Nothing outside the object reads it: no cron, secret, service or new route.

## What a backup holds

Every table of the object's SQLite, all rows, and every evidence object its ready snapshots name:

| Table | Holds |
| --- | --- |
| `watches`, `snapshots`, `changes` | the settings and scheduler state (the reads a page is compared with included), the normalized texts (BLOBs, at most 512 KiB each), every change kept |
| `blocks` | where each watched block was last found and how it is read |
| `notifications`, `intents` | the outbox and event feed, the task requests to Tasks with their state |
| `evidence_snapshots`, `evidence_deletions` | the evidence index, and the keys queued for deletion in `watch-evidence` |
| `hosts`, `robots`, `ledger`, `url_fetches`, `requests` | the etiquette per host (backoff included), robots.txt verdicts, the daily request and browser ledger, the URLs' 15 minutes, the AIP-155 request log |
| `meta` | the store's settings: digest day, guard, `pause_checks`' pause, feed floor, last pass |
| `watch_hours`, `check_hours` | the overview's hourly counts of changes, failures, checks and read times |
| `op_runs` | Home's operation runs (`backup_now`, `pause_checks`, ops.catalog.v1): codes, times and counts |
| `sqlite_sequence` | the AUTOINCREMENT heads, so snapshot ids and the event feed's sequence continue where they were |

Not backed up, by design (`EXCLUDED_TABLES` in `worker/src/backup.ts`, also listed in each manifest):

- `previews`: PreviewWatch's 15-minute store of a page fetched for the block picker, a cache of the site that is never
  read after 15 minutes.
- `captures`: CapturePage's 15-minute store of a page's picture and blocks, a cache like `previews`.
- `backup_evidence`: the backup's own record of the evidence it copied; a restore rebuilds it from the manifest.
- The `meta` rows `backup`, `restore` and `schema_version`: the store's own bookkeeping of a backup, a restore and its
  schema (the manifest records the schema version).

Evidence objects of interrupted uploads (`ready = 0`, which the next pass deletes anyway) are not copied. An object a
ready snapshot names that the evidence bucket no longer holds is listed as `missing` in the manifest.

## Schedule and steps

A job starts every day at 11:23 UTC (Mail Hero copies at 04:17, Model Router at 04:47, Tasks on Sundays at 10:00), and
at once when the object has no backup state: the first alarm after the release that bound the bucket, or the first
one of a new object. Every owner API call and Home's `status()` bring the alarm forward to a backup that is due.

An empty store (no watch and nothing a watch made) is never backed up, so a new object made after a disaster cannot
push the good backups out; Home then raises `backup_stale` three days after its first step.

A job runs one bounded step per alarm, a second apart (Workers Free: 30 s of CPU, 128 MB per invocation):

1. the tables, read page by page into gzip NDJSON parts of at most 4 MiB (16 MiB a step);
2. the evidence: each object a ready snapshot names and no earlier backup copied is read from `watch-evidence` and
   written once to `evidence/<its key>` with its SHA-256 in its metadata (at most 40 reads or 24 MiB a step, an
   object the bucket lost counted too, so a step stays far inside an invocation's 1,000 calls to Cloudflare
   services); an object copied before costs no R2 call (`backup_evidence` records it), unless the bucket has no
   `latest.json` (new, or made again after its loss): then every object is copied again;
3. the manifest, `latest.json`, then retention. A repeated last step writes only `latest.json`: a stored manifest is
   never written again.

While a job runs the scheduler waits (no check, delivery or cleanup) and so does every write, the owner's and the
private `WatchApi` binding's: the API answers `BACKUP_RUNNING` and the UI says so ("正在备份，请稍后再试"). The copy is therefore one consistent point: the rows, and the
evidence they name. A daily job takes about three steps (a few seconds); the first one copies every evidence object
(40 a step, a minute or two). A cursor moves only after its part or copy is stored, so a failed step runs again from
there and writes the same keys. Three failed steps in a row fail the job; writes go on, and it starts again 6 hours
later, or at the next daily slot after three failed jobs in a row.

## Manual backups (`backup_now`)

Home's `backup_now` (ops.catalog.v1 on the `Ops` entrypoint, `worker/src/op-runs.ts`; declared in `app.toml`) runs the
same job for one run, marked manual. The run queues it in the backup state, which holds no write; the next alarm
step (a second later) starts it before a scheduled job that is due. From then on it is the daily job exactly: the
scheduler and every owner and WatchApi write wait while it copies (`BACKUP_RUNNING`), usually a few seconds; Home's
`setGuard` and the run ledger's own rows still go through. Its manifest says `"trigger": "manual"`.

- It never takes one of the 30 scheduled places: retention keeps the newest complete manual backup beside them and
  deletes older manual ones. It becomes `latest.json` like any complete backup, and restores the same way.
- It leaves the daily slot and a failed job's retries where they were (`next_run`, `failed_jobs`): a scheduled job that
  falls due meanwhile starts right after it. It ends as a job does: a success is the newest backup (`backup_stale`
  and `backup_failed` clear), a failure is the last job failing (`backup_failed`). After a failed job, `backup_failed`
  stays up while any later job runs, and clears only when one succeeds.
- It is refused, never started, with `invalid_argument` (a target or an until), `backup_unconfigured` (no `BACKUPS`
  binding), `store_empty`, `daily_cap` (a run already started this UTC day, a failed one included), `busy` (a job
  runs, a manual one waits, or the scheduled one is due) or `recent_backup` (a complete backup within 20 hours), in
  that order.
- The run reads `queued`, then `running`, then `succeeded` (counters `rows`, `parts`, `bytes`, `evidence_objects`,
  `evidence_missing`) or `failed` (the job's code; `store_empty` if the store emptied before it started), recorded in
  the transaction that ends the job. A run is kept 30 days and a refused one a day, at most 1,000 of each.
- The ledger `op_runs` is a table of the store, so a backup holds it. A refused run is no data: it never makes a store
  non-empty, and a restore's first step clears it. While a restore runs or after it failed, `runOp` and `getOpRun`
  answer `unavailable` and write nothing. A restored backup made by `backup_now` holds its own run without an end: it
  reads `failed` (`run_lost`). Without the bucket binding a run still waiting reads `failed` (`backup_unconfigured`);
  a job already copying stays, and its run reads `running` until the job ends once the binding is back.

## Layout

```
backups/<job start>/<table>/<n>.ndjson.gz   one JSON array per row, in the manifest's column order; a BLOB as {"base64": ...}
backups/<job start>/manifest.json           written after every part: a prefix without it is incomplete
evidence/<key>                               one copy of each evidence object (customMetadata sha256)
latest.json                                  {"key": "backups/<job start>/"}, after the manifest
```

`<job start>` is the UTC second the job started (`backups/2026-10-28T112300Z/`). The manifest (format
`watch-backup-v1`) holds the schema version, each table with its columns, row count, bytes and every part's key, rows
and SHA-256, and every evidence key the snapshots name with its copy's SHA-256 and size (`evidence.objects`) or
`evidence.missing`. A job never rewrites a complete backup.

## Retention

In code, never an R2 lifecycle rule, so a stopped job never ages out the last good copies. After each new complete
backup the newest 30 complete scheduled ones are kept and, beside them, the newest complete manual one whatever its
age: only the next `backup_now` replaces it (a manifest without `trigger` counts as scheduled). So is any prefix newer
than the new one (another object's); every older complete backup and every incomplete prefix older than the new one
are deleted (a deleted backup loses its manifest first, so it is never complete with parts missing). An evidence copy
stays while any kept manifest names it and is deleted after the last one goes. Retention lists only the prefixes
under `backups/` (one LIST after each backup); a complete backup's parts are deleted by the keys its manifest names.

Watch's own evidence retention is unchanged (the latest 20 captures per watch and the rule references): a copy of a
capture Watch has pruned stays only as long as a kept backup names it, about 30 days, or, when the newest manual
backup names it, until the next `backup_now` replaces that backup. That backup keeps its rows as long, a watch deleted
since included.

## Status and alerts

- The 运行 page (formerly 健康) shows 备份 (the newest complete backup's age, or that the last job failed) and, after a restore, its
  verification. `GET /api/v1/backupStatus` (GetBackupStatus of common.backup.v1's BackupService, which every app with
  its own backup serves alike; proto/README.md) answers the same facts: the job's `state`, the newest backup, its
  second copy and the last restore with its evidence counts as `objects`; GetServiceStatus embeds it as `backup`.
- Home's tile (ops-v1): the counter `backup_age_seconds` and `last_backup_at`; `backup_stale` (critical: no complete
  backup, scheduled or manual, for 3 days, counted from the first step while there is none) and `backup_failed`
  (warning: the last job failed, and no job has succeeded since). Both are app-only signals (`app.toml`).

## Second copy

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`watch`, `watch-copies`; `worker/src/second-copy.ts`, the shared `@ziyixi/backup-copy`), so a loss of the account's R2
leaves a copy elsewhere ([second copies](../../docs/backup-second-copies.md)):

- After a backup completes, scheduled or manual, the alarm copies it a second apart when neither a restore nor a backup
  step is due, so never while a job or a restore runs: each step at most 10 objects or 32 MiB, its parts table by table,
  then the evidence copies its manifest names (each under its key in `watch-backups`, `evidence/<key>`), and the
  manifest last. A copy is complete only once its manifest is there. An evidence copy is copied once: one the last
  complete copy's manifest named is already in the namespace and is skipped, so once the object has copied a backup,
  a day sends only its new evidence. The first copy in an object (after the release, or after a restore into a new
  object) skips none: it sends every evidence copy, and after a restore each one the namespace holds already is found
  there by its metadata.
  Storage is create-only: a key already there with the same content is taken as copied, one with other content ends
  the copy `copy_conflict` and is never overwritten. A failed step is tried again a minute later from the object it
  stopped at, reading that object's metadata first; three in a row end the copy `storage_error`, and a copy that ended
  failed is tried again from there an hour later, three times for a backup.
- Home's tile reports `second_copy_at_ms` and `second_copy_backup_at_ms` once a copy completed, and the warnings
  `second_copy_failed` (its code counted) and `second_copy_stale` (no copy of a backup from the last three days).
  Without the binding nothing is copied or reported. Its state is the object's key-value key `second_copy`, outside
  every table a backup holds; a restore never reads the copy.
- **New account.** Before its first copy the object checks the namespace (the package's
  [pull-back](../../packages/backup-copy/README.md#pull-back), state key `second_copy_pull`, kept out of backups
  like the copy's): when the bucket lacks the newest complete copy, as a new account's empty bucket does, it puts
  that copy back under the same keys with the `evidence/` copies its manifest names, the manifest last, and points `latest.json` at it when the bucket has
  none, so the restore below finds it. Until Storage has restored itself and is connected to Dropbox it tries again every hour
  and `second_copy_failed` names what it waits for. On an account that has its bucket the check is one listing and ends
  `present`. Storage's [rolling retention](../../docs/backup-second-copies.md#rolling-retention) keeps the newest seven copies and the newest one a drill proved, and retires older ones into the namespace's trash for 14 days (with the `evidence/` copies no kept manifest names); for an older copy, download its `backups/<job start>/` and the `evidence/` copies its manifest names into a bucket and restore as below.

## Storage and execution bounds

Backup/restore step limits and retained evidence are enforced by the code and runtime tests. Account quotas are shared; observed storage and step counts determine recovery planning. A stopped job keeps its last good copies. No unmeasured size estimate is a billing or recovery guarantee.

## Restore

The restore runs inside `WatchState`: it reads a named backup from its own `BACKUPS` bucket, checks each part's SHA-256
and row count before it inserts a row, and works only on an EMPTY store (no watch, snapshot, change, event, task
request or evidence index; otherwise `STORE_NOT_EMPTY`). It runs in bounded alarm steps a second apart:

1. it clears the store's operational rows (a new object's alarm writes a few);
2. it copies every evidence object of the manifest back into `watch-evidence` (the bound evidence bucket), its copy's
   SHA-256 checked first; an object the bucket already holds with the same size stays (a copy that fails its hash is
   never written and is counted). A step looks at most at 200 objects (a HEAD each) and copies at most 40 or 24 MiB;
3. it loads the parts, one transaction per part with its cursor, so a repeated step never loads a part twice;
4. it counts every table against the manifest (the verification), then keeps the old state from acting again:
   notifications the backup had not delivered are marked delivered and open task requests end `superseded` (code
   `restored`) without being sent, so no burst of old tasks reaches Tasks; the changes stay in the inbox. The event
   feed's sequence moves 2^32 ahead and its floor with it: a reader's saved position (Personal MCP's Dots) gets
   `CURSOR_EXPIRED` once, reports the gap and takes a new baseline, and no new event repeats a sequence it saw, so no
   old Work report is made again. The next alarm backs the restored store up (the evidence copies are already in the
   bucket, so it writes only its parts; after an `upload` into a new bucket, which has no `latest.json`, it copies
   the evidence once more).

The evidence goes first, so no restored row names an object that is not back yet. While the restore runs, or after it
failed, every other write is refused (`RESTORE_RUNNING`; Home's `setGuard` answers `unavailable`), the scheduler and
the daily backup wait; reads go on. Three
failed steps in a row fail it (`part_missing`, `part_mismatch`, `count_mismatch`, `manifest_changed` or
`storage_error`); writes stay refused, and starting the restore again begins from step 1. The 运行 page shows its
progress and, when it ends, its verification: the rows of every table against the manifest and the evidence counts
(restored, already present, missing, failing their hash).

### Recent mistake: Cloudflare's point-in-time recovery

SQLite Durable Objects keep 30 days of point-in-time recovery (`ctx.storage.getBookmarkForTime` and
`onNextSessionRestoreBookmark`). Watch has no owner call for it, and it cannot be rehearsed locally, so it is not a
path today: a recent mistake is restored from the daily backup like anything else (losing at most a day).

### Getting an empty store

- **The object's data is wrong or lost, the Worker works**: point the Worker at a new object. Change `WATCH_OBJECT` in
  `worker/src/env.ts` from `watch-v1` to `watch-v2` (then `-v3`, never a name used before) and push; `Watch deploy`
  ships it. Every route, Ops and `WatchApi` then address the new, empty object. The old one keeps its data and stops:
  its next alarm sees that the Worker no longer addresses it and never arms another (no check, task or backup). To go
  back, set the old name again: the first API call arms its alarm. Both objects use the same `watch-evidence`, so
  evidence the new object has pruned meanwhile is gone for the old one too (its snapshots say unavailable).
- **The namespace or the account is gone**: deploy the Worker (`docs/rebuild.md`); its `watch-v1` is a new, empty
  object.
- **`watch-backups` is gone too**: create it through `infra/` ("Infra apply"), then upload an owner download into it
  (below) before restoring.
- **Only `watch-evidence` is gone**: the rows are intact. Restore into a new object (the first case): the restore puts
  the evidence back.

### Step by step

1. If the old object still runs, nothing needs stopping by hand: the new object takes over at the deploy, and the old
   one stops at its next alarm.
2. Make the store empty (above) and open `https://watch.ziyixi.science/status` signed in. On an empty store the page
   offers 从备份恢复: leave the name empty for the newest backup (`latest.json`), or type one
   (`backups/2026-10-28T112300Z/`; the R2 dashboard or `download` lists them). The API call is the same:
   `POST /api/v1/backupStatus:restoreBackup` (BackupService's RestoreBackup) with `{"backup": ""}`, behind Access, the
   exact Origin and `X-CSRF-Token: 1` like every owner write. The private `WatchApi` binding may not call it. Its
   refusals are common.backup.v1's reasons (`STORE_NOT_EMPTY`, `BACKUP_NOT_FOUND`, `BACKUP_UNSUPPORTED`) and Watch's
   own `RESTORE_RUNNING` and `BACKUP_RUNNING`.
3. Refresh the page until it says 已从 … 恢复, then compare the verification: every table `n / n 行`, evidence
   缺失 0 and 校验不符 0. A failed restore names its code; start it again (the same name or another backup).
4. Check a watch and its evidence (查看截图); the first checks then run as after any downtime. A pending change of the
   backup is confirmed by its confirmation fetch as usual and may be notified once.
5. The restored object backs itself up at its next alarm, a second after the restore: 运行 and Home show that
   backup's age, then a new one every day at 11:23 UTC.

### On the owner's machine

`tools/backup-restore.ts` (Node, no dependencies) works on a private directory outside the repository, owner-only, and
never prints row or page content. `PRIV` names that isolated recovery directory; handle its contents through the existing controlled recovery process. From `watch/`:

```sh
node tools/backup-restore.ts download --out "$PRIV/restore" --remote                      # the newest backup
node tools/backup-restore.ts download --out "$PRIV/restore" --remote --backup backups/<job start>/
node tools/backup-restore.ts verify --in "$PRIV/restore"
node tools/backup-restore.ts upload --in "$PRIV/restore" --bucket watch-backups --remote  # into a new, empty bucket
```

`download` reads `latest.json` (or the named backup), the manifest, every part and every evidence copy with
`wrangler r2 object get --remote`, and checks each against the manifest's SHA-256; `verify` checks a download again
(SHA-256, gzip, rows and columns, evidence sizes). `upload` puts a checked download into a bucket, the evidence and
parts first and the manifest last, never `latest.json`: name the backup when restoring from it. `--local --persist-to
<dir>` in place of `--remote` works on local buckets.

### What a restore does not bring back

- What happened after the backup (at most a day): its changes, events and evidence. The first checks after the
  restore compare the pages with the restored notified state and report what changed since, as after any downtime.
- Tasks the backup had not handed to Tasks yet (settled, not sent: the changes are in the inbox), and Tasks' or
  Personal MCP's own records, which their apps keep.
- The Worker's secrets (`ACCESS_OWNER*`, from GitHub as at every deploy) and its code and configuration (git).
- PreviewWatch's 15-minute cache, and the backup state: the new object keeps its own and backs itself up right
  after the restore.

### Drill mode

`startDrill` (`worker/src/restore.ts`) runs this same restore for the monthly restore drill of `packages/backup-kit`
(`src/drill.ts`): the newest complete backup (`latest.json`) into a scratch object of the class, with every check and
the settling above on real rows. It writes nothing into the evidence bucket: the evidence step reads every copy the
manifest names from the backup bucket and checks its size and SHA-256, and a copy that is gone or differs fails the
drill (`evidence_mismatch`) once the rows were counted. Its end, passed or failed, deletes every row but the schema
version and keeps only the restore's state, which stays unfinished, so the scratch never checks a page, notifies or
backs itself up, and the next drill starts over it. `drillView` gives the shared drill its outcome.

WatchState runs it every month (`worker/src/state.ts`): once the store's first complete backup exists, the
main object's Alarm calls the kit's `drillTick` whenever `drillDue` comes (a drill every 30 days, a day after one that
failed or was refused, the running one read back every 5 minutes, failing `drill_timeout` after 6 hours). The drill
runs in the object named `restore-drill-own`, which the Worker never addresses: `drillStart` and `drillState` answer
only there, and its Alarm runs only the restore's steps and arms nothing once the drill ended. The main object keeps
the drill's record under the key-value key `own_restore_drill` (not in any backup); its Ops reports
`restore_drill_age_hours` once one passed and two warnings, `restore_drill_failed` (the newest drill failed, its code
as a metric) and `restore_drill_stale` (no passed drill for 35 days), as `app.toml` declares
(`[platform.restore_drill] by = "self"`).

## Tested

- `worker/test/runtime/backup.test.ts` (workerd, real SQLite and R2): a store with a row in every table backed up in
  bounded steps (parts within 4 MiB, 16 MiB and 40 evidence copies a step, one PUT per object), the next day copying no
  evidence again; a failed step repeated without duplicates; a failed job retried 6 hours later; 30 kept backups and
  their evidence, nothing older; an empty store skipped; restores refused (store not empty, unknown, newer schema);
  a restore with lost evidence equal row for row and byte for byte, with its verification; a changed part failing a
  restore that a repeated restore then completes; Home's view; the R2 calls of a step (210 evidence objects and 45
  lost ones: at most 40 GETs a backup step, at most 200 HEADs a restore step); the restored store's own backup at its
  next alarm; a repeated last step that never rewrites the manifest; a newer prefix and its evidence kept; a backup
  bucket emptied and made again getting every evidence copy again; a table the backup cannot name failing the job
  while the scheduler goes on; manual backups (a failed one leaving the schedule and keeping `backup_failed` through the
  next job, one beside the 30 scheduled ones that the next manual one replaces, one whose store emptied); the restore
  drill's scratch (every table checked and emptied with no call to the evidence bucket, started over, a changed
  evidence copy failing `evidence_mismatch`, an owner's restore and a drill never over each other).
- `worker/test/runtime/restore.test.ts` also runs the monthly drill: the store's first call right after its first
  backup, the scratch's own steps to a passed drill with every table verified and no alarm after, the store reading it
  back 5 minutes later and Ops reporting `restore_drill_age_hours`; `worker/test/ops-golden.test.ts` its two warnings.
- `worker/test/runtime/ops.test.ts` (the real `WatchState` through the `Ops` entrypoint): `backup_now` refused without
  the bucket, on an empty store, after a recent backup and past its daily run; queued without holding a write, then
  copying with writes refused, succeeded with its counters and a manual manifest, the daily slot unchanged;
  `unavailable` with nothing written while a restore runs, and the restored run read as lost. `worker/test/op-runs.test.ts`
  (Node) holds `app.toml`'s declaration to the code, the refusals' order and the ledger's bounds.
- `worker/test/runtime/restore.test.ts` (the real `WatchState`): a day of watches, changes, a screenshot, tasks and an
  unsent task request backed up from the alarm with writes refused meanwhile; `download`, `verify` and `upload` with
  wrangler into a new namespace's bucket; the owner's restore there (the private binding refused, writes and Home's
  guard refused meanwhile, its own backup right after), equal row for row with every evidence object byte for byte in an empty evidence bucket; then a day of
  checks and the digest send no task and a saved feed position expires. An object the Worker no longer addresses stops
  its alarm.
- `tools/test/backup-restore.test.mjs`: the tool against a stand-in for wrangler.

None of this is a production restore yet.

The committed synthetic build/test path is `bazel test //watch:check`. Runtime backup/restore tests and tool checks are selected as leaves from that facade; remote recovery commands above are separate authorized operator work.

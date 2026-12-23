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

The manifest also keeps each AUTOINCREMENT table's head, so snapshot ids and the event feed's sequence continue where they
were.

Not backed up, by design (`EXCLUDED_TABLES` in `worker/src/backup.ts`, also listed in each manifest):

- `previews`: PreviewWatch's 15-minute store of a page fetched for the block picker, a cache of the site that is never
  read after 15 minutes.
- `captures`: CapturePage's 15-minute store of a page's picture and blocks, a cache like `previews`.
- `backup_evidence`: the kit's own record of the files it copied; a restore writes it anew.
- The `meta` row `schema_version` (the manifest records it), and the object's key-value storage: the state of the backup, a
  restore, the drill and the second copy.

Evidence objects of interrupted uploads (`ready = 0`, which the next pass deletes anyway) are not copied. An object a
ready snapshot names that the evidence bucket no longer holds is listed as `missing` in the manifest.

## Schedule and layout

`worker/src/backup.ts` names what the shared job of [`@ziyixi/backup-kit`](../../packages/backup-kit/README.md) copies, and
`app.toml` declares the job `watch-backup`: daily at 11:23 UTC, on the object's own Alarm. A look records the slot it owes
and backs the store up; one that was missed is made up once, and a job that fails three steps in a row is tried again an hour
later, for up to 24 hours ([scheduled jobs](../../docs/jobs.md)). An object without a record of a backup, right after a
restore for example, backs itself up at once. An empty store (no watch and nothing a watch made) is never backed up, so a new
object made after a disaster cannot push the good backups out.

The job copies the tables in steps, then each file a ready snapshot names that no earlier backup copied (at most 40 a step),
then writes the manifest. While it runs the scheduler waits (no check, delivery or cleanup) and so does every write, the
owner's and the private `WatchApi` binding's: the API answers `BACKUP_RUNNING` and the UI says so ("正在备份，请稍后再试"). The
copy is therefore one moment: the rows, and the files they name. A daily job takes a few seconds, the first one in a new
bucket a minute or two.

```
backups/<job start>/tables/<table>/<n>.ndjson.gz   gzip NDJSON, one JSON array per row, in primary key order
backups/<job start>/manifest.json                  written after every part: a prefix without it is incomplete
evidence/<key>                                     one copy of each file (customMetadata sha256), named by any backup
latest.json                                        {"key": "backups/<job start>/"}, written after the manifest
```

`<job start>` is the UTC second the job started (`backups/2026-10-28T112300Z/`). The manifest (`watch-backup-v2`) holds the
schema version, what started the job (`trigger`), each table with its statement, columns, rows and every part's rows and
SHA-256, and every file the snapshots name with its copy's SHA-256 and size (`evidence.objects`) or `evidence.missing`.

An older backup is `watch-backup-v1`, a layout of its own that this release does not read ([how to restore
one](#a-backup-of-the-former-layout)); the first release with v2 made a new backup at once. Retention, the second copy and the files under `evidence/` are the same for both.

## Manual backups (`backup_now`)

Home's operation `backup_now` (ops.catalog.v1 on the `Ops` entrypoint) asks for one more backup: the daily job for one run,
marked manual. The next Alarm step, about a second later, starts it. The scheduler and every owner and WatchApi write wait
from the moment it is accepted until it ends (`BACKUP_RUNNING`), usually a few seconds; Home's `setGuard` still goes through.
It leaves the daily job where it was and ends like any job: a success is the newest backup (`latest.json`, `backup_stale` and
`backup_failed` clear), a failure is the last job failed (`backup_failed`) and is not retried.

It is refused, and starts nothing, without the bucket's binding (`backup_unconfigured`), on an empty store (`store_empty`),
once a run already started this UTC day, a failed one included (`daily_cap`), while a job runs (`busy`), and within 20 hours of
the last complete backup (`recent_backup`). The object's table `op_runs` keeps each run, codes, times and counts only (30
days, a refused one a day); the daily backup holds it like every table, and a store with nothing else still counts as empty.
While a restore is unfinished, Home's calls answer `unavailable` and write nothing.

## Retention

In code, never an R2 lifecycle rule, so a stopped job never ages out the last good copies: the newest 30 complete scheduled
backups are kept, and beside them the newest complete manual one, whatever its age, and the one the newest passed drill
proved. A file's copy stays while any kept manifest names it and is deleted after the last one goes. A job never rewrites or
deletes a kept backup.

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
`watch`, `watch-copies`; the shared `@ziyixi/backup-copy`), so a loss of the account's R2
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

The restore runs inside `WatchState` (`worker/src/restore.ts`, the kit's `sqlRestore`): it reads a named backup from its own
`BACKUPS` bucket and works only on an EMPTY store (no watch, snapshot, change, event, task request or evidence index;
otherwise `STORE_NOT_EMPTY`). It runs in bounded alarm steps a second apart:

1. it copies every file of the manifest back into `watch-evidence`, its copy's size and SHA-256 checked first; one the bucket
   already holds with the same size stays, and one whose copy is gone or differs is counted, never written. The files go
   first, so no restored row names one that is not back yet;
2. it clears the rows a new object's alarm wrote and loads the parts, each one's SHA-256 and row count checked, its rows read
   back and compared, one transaction with the cursor, so a repeated step never loads a part twice;
3. it counts every table against the manifest (the verification), then keeps the old state from acting again:
   notifications the backup had not delivered are marked delivered and open task requests end `superseded` (code
   `restored`) without being sent, so no burst of old tasks reaches Tasks; the changes stay in the inbox. The event
   feed's sequence moves 2^32 ahead and its floor with it: a reader's saved position (Personal MCP's) gets
   `CURSOR_EXPIRED` once, reports the gap and takes a new baseline, and no new event repeats a sequence it saw, so no
   old Work report is made again. The next alarm backs the restored store up.

While the restore runs, or after it failed, every other write is refused (`RESTORE_RUNNING`; Home's `setGuard` answers
`unavailable`), the scheduler and the daily backup wait; reads go on. Three failed steps in a row fail it (`part_missing`,
`part_hash_mismatch`, `insert_failed`, ...); writes stay refused, and starting the same restore again goes on from the part
it stopped at. The 运行 page shows its progress and, when it ends, its verification: the rows of every table against the
manifest and the counts of the files (restored, already present, missing, failing their hash).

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
node tools/backup-restore.ts sqlite --in "$PRIV/restore" --out "$PRIV/watch.sqlite"         # the rows, to read locally
node tools/backup-restore.ts upload --in "$PRIV/restore" --bucket watch-backups --remote  # into a new, empty bucket
```

`download` reads `latest.json` (or the named backup), the manifest, every part and every evidence copy with
`wrangler r2 object get --remote`, and checks each against the manifest's SHA-256; `verify` checks a download again
(SHA-256, gzip, rows and columns, evidence sizes). `upload` puts a checked download into a bucket, the evidence and
parts first and the manifest last, never `latest.json`: name the backup when restoring from it. `--local --persist-to
<dir>` in place of `--remote` works on local buckets.

### A backup of the former layout

`watch-backup-v1` backups end with the release of December 2026, and the last of them leaves the bucket 30 backups later.
Two commits restore them, both on this machine. `42146c912f73539b3708b064ab940fa9b0918913` has the code of the last release that
wrote them: it loads the backup into a local store. `60bac51520e7aa426fa5bd33e560cc54f14194e8` opens that store and writes a backup
in today's layout, which is then restored as above. Keep the line `DEV_FAKE_UPSTREAM` of `.dev.vars.example`: with
nothing listening there, no page is fetched.

1. Check the old release out outside the repository, fetch the backup with its own tool and start it on a local store:
   ```sh
   git worktree add --detach "$PRIV/old" 42146c912f73539b3708b064ab940fa9b0918913
   cd "$PRIV/old" && pnpm install --frozen-lockfile && cd watch && cp .dev.vars.example .dev.vars
   node tools/backup-restore.ts download --backup backups/<job start>/ --out "$PRIV/v1" --remote
   node tools/backup-restore.ts upload --in "$PRIV/v1" --bucket watch-backups --local --persist-to "$PRIV/store"
   cd worker && npm run dev -- --persist-to "$PRIV/store"
   ```
2. Restore, and stop it once `http://127.0.0.1:8791/api/v1/backupStatus` shows `restore.state` `succeeded`:
   ```sh
   curl -X POST http://127.0.0.1:8791/api/v1/backupStatus:restoreBackup -H 'Origin: http://127.0.0.1:8791' \
     -H 'Content-Type: application/json' -H 'X-CSRF-Token: 1' \
     -d '{"name":"backupStatus","backup":"backups/<job start>/"}'
   ```
3. Check `60bac51520e7aa426fa5bd33e560cc54f14194e8` out in the same way as `$PRIV/between`. With the same `.dev.vars`,
   start it on the same store with the same command and open that address once more: it answers a new `last_backup`
   within a minute. Stop it and fetch that backup, with the tool of this checkout:
   ```sh
   node tools/backup-restore.ts download --out "$PRIV/restore" --local --persist-to "$PRIV/store"
   ```
4. `upload` that download into `watch-backups`, name it in [step 2](#step-by-step), and remove both worktrees with
   `git worktree remove --force`.

### What a restore does not bring back

- What happened after the backup (at most a day): its changes, events and evidence. The first checks after the
  restore compare the pages with the restored notified state and report what changed since, as after any downtime.
- Tasks the backup had not handed to Tasks yet (settled, not sent: the changes are in the inbox), and Tasks' or
  Personal MCP's own records, which their apps keep.
- The Worker's secrets (`ACCESS_OWNER*`, from GitHub as at every deploy) and its code and configuration (git).
- PreviewWatch's 15-minute cache, and the backup state: the new object keeps its own and backs itself up right
  after the restore.

### The monthly drill

Once the store's first complete backup exists, its Alarm starts a drill of the newest one and then one every 30 days
(`@ziyixi/backup-kit` `drillTick`: a day after one that failed, the running one read back every 5 minutes, failing
`drill_timeout` after 6 hours). It is this same restore in the object `restore-drill-own`, which the Worker never addresses,
with the settling above on real rows; it writes nothing into the evidence bucket but reads and checks every file's copy, and a
copy that is gone or differs fails it (`evidence_mismatch`). Its end empties the scratch. Ops reports
`restore_drill_age_hours` once one passed and two warnings, `restore_drill_failed` and `restore_drill_stale` (no passed drill
for 35 days), as `app.toml` declares (`[platform.restore_drill] by = "self"`).

## Tested

- `@ziyixi/backup-kit`, `backup-copy` and `ops-kit` test the job, its files, retention, manual runs, the restore, the drill
  and the second copy themselves.
- `worker/test/runtime/restore.test.ts` (the real `WatchState` in workerd): a day of watches, changes, a screenshot, tasks and
  an unsent task request backed up from the alarm with writes refused meanwhile, every table but the excluded ones in it;
  `download`, `verify` and `upload` with wrangler into a new namespace's bucket; the owner's restore there (the private
  binding, writes, Home's guard and its runs refused meanwhile, its own backup right after), equal row for row with every
  file byte for byte in an empty evidence bucket; then a day of checks and the digest send no task and a saved feed position
  expires. Also the monthly drill, and an object the Worker no longer addresses stopping its alarm.
- `worker/test/runtime/second-copy.test.ts`: two days' copies, each file sent once.
- `worker/test/runtime/ops.test.ts`: `backup_now` through the `Ops` entrypoint; `worker/test/op-runs.test.ts` holds
  `app.toml`'s declaration to the code, `worker/test/ops-golden.test.ts` the status and its warnings.
- `tools/backup-restore/test/object-kit.test.mts`: the owner's tool against a stand-in for wrangler.

None of this is a production restore yet.

The committed synthetic build/test path is `bazel test //watch:check`. Runtime backup/restore tests and tool checks are selected as leaves from that facade; remote recovery commands above are separate authorized operator work.

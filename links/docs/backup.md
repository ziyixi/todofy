# Backup and restore

The links app's D1 database `links` holds the only copy of every short link, its kept revisions and the request IDs
of the last day. Two copies protect it: D1 Time Travel (7 days on Workers Free) for a recent mistake, and the app's
own daily backup in its private R2 bucket `links-backups`, with a second copy in Dropbox, for older points and a lost
database. An empty database [restores itself](#a-lost-database-comes-back-by-itself) from the newest one.

## What the daily backup holds

Every table of `migrations/`, every row and every column (`worker/src/backup.ts`):

| Table | What it is |
| --- | --- |
| `links` | every link, deleted ones too until they are purged (key, target, path mode, visibility, description, tags, expiry, times, current revision, etag) |
| `link_revisions` | the content of each kept revision, the last 20 per link (undo and rollback) |
| `request_log` | the first answer of each mutation sent with a request ID, kept for a day (a repeat gets the same answer) |

Nothing is left out. wrangler's own `d1_migrations` is not copied: the manifest names the newest applied migration,
and the release applies the migrations before the Worker runs. The app keeps no click or visit data (a redirect writes nothing,
[design](design.md) §1), so there is none to copy. `test/runtime/backup.test.ts` fails when a migration adds a table
or a column that `BACKUP_TABLES` does not name.

### Schedule and steps

The Alarm of one SQLite Durable Object, `LinksBackup` (binding `BACKUP_ALARM`, one object `backup-v1`,
`worker/src/backup-object.ts`), runs the shared daily job of
[`@ziyixi/backup-kit`](../../packages/backup-kit/README.md) (`d1Backup`), the plugin `backup`; there is no cron
trigger. `worker/src/backup.ts` says what is the app's own: the format, the tables and the change mark. When it runs is
its `[[jobs]]` row in `app.toml` ([docs/jobs.md](../../docs/jobs.md)): daily at 05:25 UTC, a missed day made up, and at
once in an object that never ran it. The object keeps the job's record (its key `job:links-backup`), the backup's state
(`backup`), the second copy's and the run ledger of manual backups (below), nothing of the links.

Every Alarm sets the next one, so once armed the backup depends on no other app. `arm()` sets the first one and brings
back a lost one: Home's tick calls it through `Ops.status()`, and so does the owner's first request under `/_/` in each
isolate; a short link never does. It needs no secret, credential or binding to another app; "Infra apply" created the
bucket (`infra/storage.tf`).

Each step reads up to 4 MiB of rows, in pages of at most 1,000 rows and half a MiB, and the next one follows a second
later, so a backup of the app at its caps (1,000 links with 20 kept revisions each and every field at its longest, some
70-80 MB of rows) takes under a minute. The first step also reads the newest applied migration and the change mark (each
table's row count and the newest `links.update_time`), the last one the change mark again, then writes `manifest.json`
and `latest.json` and cleans up. A table's cursor (the last key stored) moves only after its part is stored, so a failed
step reads the same pages again and overwrites the same keys, a minute later. Three failed steps in a row fail the
try; the next one starts over an hour later, until the next day's backup takes its place.

### Layout

```
backups/<job start>/<table>/<n>.ndjson.gz   one gzip part per table and step: one JSON array per row, in the
                                            manifest's column order, rows in key order
backups/<job start>/manifest.json           written last: a prefix without it is incomplete
latest.json                                 {"key": "backups/<job start>/"}, after the manifest
```

`<job start>` is the UTC second the job started, e.g. `backups/2026-10-28T052500Z/`. The manifest (format
`links-backup-v1`) has a `links` section: `schema_version` (the newest applied migration), `change_mark` (`start`
and `end`) and each table with its `columns`, `key`, `rows`, `bytes` and every part's key, row count, size and
SHA-256. Each part also carries its SHA-256 as R2 custom metadata, and a manual backup's manifest the custom metadata
`trigger: manual`; a restore reads both kinds alike.

### Retention

After each new backup the newest 30 complete scheduled ones and the newest manual one are kept, and older complete
ones and every incomplete prefix older than the new one are deleted: a manual backup never takes one of the 30
places. A job never rewrites a complete backup and never deletes a prefix newer than its own. It lists the bucket by
prefix and checks each one's manifest (its custom metadata names a manual one), so its cost does not grow with the
parts. Retention is in the code, not an R2 lifecycle rule: a stopped job never ages out the last good copies.

### A manual backup (`backup_now`)

Home can ask for a backup now through the `Ops` entrypoint: the ops.catalog.v1 operation `backup_now` (T1, no target,
no until; `worker/src/ops-catalog.ts`, [ops-v1 implementation notes](../../contracts/ops-v1/IMPLEMENTATION.md#3i-links)).
`runOp` records the run in `LinksBackup`'s own SQLite (`op_runs`, [`@ziyixi/ops-kit`](../../packages/ops-kit/README.md)'s
ledger: a started run kept 30 days, a refused one a day, at most 1,000 of each), idempotent per `run_id`, and starts the
job at once. It is the daily job's own steps: redirects and owner edits go on, nothing pauses. A manual job leaves the
daily start and a failed job's retries where they were; it ends like a scheduled one (a success clears `backup_failed`
and `backup_stale`, a failure raises `backup_failed`), and the step that stores its end records the run `succeeded`
(counters `rows`, `parts` and `bytes`) or `failed` with it. `getOpRun` reads the ledger alone.

It starts at most once per UTC day (a failed run counts) and is refused without the bucket (`backup_unconfigured`),
after a run this UTC day (`daily_cap`), while a job runs (`busy`) and when a complete backup finished less than 20 hours
ago (`recent_backup`: under the day between two scheduled jobs, so a day whose job failed can always be backed up by
hand). A database without a row is never backed up, by the clock or by hand (`store_empty`): its backup would become the
newest one. The app has no switch that keeps automatic backups off: the bucket's binding is the only one.

### What Home shows

The 短链接 tile is the app's Ops answer (`worker/src/ops.ts`, contracts/ops-v1): `backup_age_seconds` and
`last_backup_at` once a backup is complete, `backup_stale` (critical: no complete backup for 3 days, or 3 days after
the first step while there is none) and `backup_failed` (warning: the last job that ended failed, or the backup's object
did not answer; a later job, manual, retry or daily, keeps it while it runs, until a complete backup).
Its `capabilities` name `op_catalog`: the same entrypoint runs `backup_now` (above). Beside it Home probes
`/robots.txt` anonymously, so a broken Custom Domain or route shows on the same tile.

Owner edits continue while a job runs, so the copy is a fuzzy snapshot: an edit made meanwhile may or may not be in
it, and the manifest's two change marks then differ. The bucket holds every link, private ones
too: keep it private.

### Second copy

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`links`, `links-copies`; `@ziyixi/backup-kit`'s `backupHost` with the shared `@ziyixi/backup-copy`), so a loss of the account's R2
leaves a copy elsewhere ([second copies](../../docs/backup-second-copies.md)):

- After a backup completes, scheduled or manual, the LinksBackup object's Alarm copies it a second apart, after the
  backup's own step and never while a job runs: each step at most 10 objects or 32 MiB, its parts table by table and
  the manifest last, each under its key in `links-backups`. A copy is complete only once its manifest is there. Storage
  is create-only: a key already there with the same content is taken as copied, one with other content ends the copy
  `copy_conflict` and is never overwritten. A failed step is tried again a minute later from the object it stopped at,
  reading that object's metadata first; three in a row end the copy `storage_error`, and a copy that ended failed is
  tried again from there an hour later, three times for a backup.
- The 短链接 tile reports `second_copy_at_ms` and `second_copy_backup_at_ms` once a copy completed, and the warnings
  `second_copy_failed` (its code counted) and `second_copy_stale` (no copy of a backup from the last three days).
  Without the binding nothing is copied or reported. Its state is the object's key `second_copy`, beside the backup's:
  never in D1 or the bucket.
- Storage's [rolling retention](../../docs/backup-second-copies.md#rolling-retention) keeps the newest seven copies and
  the newest one a drill proved, and retires older ones into the namespace's trash for 14 days.

## Recent mistake: Time Travel (within 7 days)

From `links/worker`, find the time just before the mistake and restore the database in place (the owner's decision;
it rewinds every link to that time):

```sh
npx wrangler d1 time-travel info DB --config ../wrangler.toml
npx wrangler d1 time-travel restore DB --timestamp <RFC 3339 time> --config ../wrangler.toml
```

## A lost database comes back by itself

`LinksBackup` notices a database without a row and fills it from the newest backup; nobody starts it
([`d1StoreHost`](../../packages/backup-kit/README.md#a-d1-database-that-restores-itself)). In a new account the bucket is
empty too, so the object first fetches the newest second copy from Dropbox, under its own keys. It asks Storage at the
owner's first request or Home's first tick and then hourly until Storage is connected to Dropbox and has restored
itself, and the restore follows within seconds of the copy.

- **Until then** the owner API answers `RESTORE_RUNNING` (UNAVAILABLE; the launcher shows 正在从备份恢复短链接，完成后再打开),
  so nothing is written to the empty database that would keep the backup out, and Home shows the tile with
  `maintenance`. Redirects are never held: a key that is not back yet is a 404.
- **No backup anywhere.** Once Storage answers that it holds no copy, the app serves its empty database. With no answer
  from Storage at all it serves after an hour, and a copy found later still fills the database while it is empty.
- **Never over data.** One D1 transaction checks that no table has a row and closes the database (the table
  `restore_running`); a database with a single row is never written to.
- **Checked.** Each part is checked against its SHA-256 and row count, and each row is compared with its line, value for
  value, in the transaction that loads it. The restore ends when every table has the manifest's count. A step that fails
  is tried again a minute later, and an hour later after three in a row; the Alarm goes on from the part it stopped at.
- **Its last step** deletes revisions newer than their link's row, or without one (`LINKS_RESTORE` in
  `worker/src/backup.ts`): an edit made after the job read that row, which the next edit of the key would collide with.

### Into another database of the same account

For a database that is broken but not gone, or to go back to an older backup than Time Travel reaches:

1. Do not edit in the launcher until step 5. Redirects keep working from the old database meanwhile.
2. From `links/worker`, create the database: `npx wrangler d1 create links-restore`. It prints the new id. Set the `links`
   entry of `[d1_databases]` in `config/resources.toml` to it, run `python3.12 tools/cloud-config/generate.py` (it
   rewrites `links/wrangler.toml`) and commit without pushing. The committed `database_name` stays `links`, because
   wrangler binds the database by its id. Apply the migrations: `npx wrangler d1 migrations apply DB --remote --config
   ../wrangler.toml`.
3. The restore takes the backup `latest.json` names. For an older one (the R2 dashboard lists the prefixes) name it
   there:
   ```sh
   printf '{"key":"backups/<job start>/"}' | npx wrangler r2 object put links-backups/latest.json --pipe --remote
   ```
4. Deploy the app once by hand: the release's preflight finds the live `DB` binding on the old id and stops
   (`STATEFUL_BINDING_CHANGED` needs a manual change). This step is not rehearsed. From a clean checkout of that commit,
   as `tools/cloud-release/release.py` does it but without `--secrets-file`, so the Worker keeps its secrets (`PRIV` is a
   private directory outside the repository):
   ```sh
   pnpm install --frozen-lockfile --ignore-scripts
   source_sha=$(git rev-parse HEAD)
   source_tree=$(git rev-parse 'HEAD^{tree}')
   bazel build //links --stamp --embed_label="$source_tree"
   archive=$(bazel cquery //links --stamp --embed_label="$source_tree" --output=files)
   mkdir "$PRIV/compiled-links"
   tar -xzf "$archive" -C "$PRIV/compiled-links"
   node tools/cf-guard/cf-guard.mjs --config links/wrangler.toml
   (cd links/worker && GITHUB_SHA="$source_sha" node ../deploy/deploy-vars.mjs exec -- \
     npx --no-install wrangler deploy "$PRIV/compiled-links/worker/index.js" --no-bundle \
     --config ../wrangler.toml --assets "$PRIV/compiled-links/web/dist")
   ```
   Push the commit to `main`: its preflight now finds the binding it expects and releases the same code.
5. Open the launcher (`https://s.ziyixi.science/_/`): the first request starts the restore, which takes a few minutes at
   most, and then it lists the links, 显示已删除 the deleted ones, and a link's history its kept revisions.
6. `infra/` still holds the old database as `cloudflare_d1_database.app["links"]`, so the reconcile reports the id
   difference, and the new database as unregistered, until the infra state is moved to it
   ([import notes](../../infra/README.md#scope)). Keep the old database until then and until the restored one has run for
   a while, then delete it on purpose (`npx wrangler d1 delete <old name>`); it holds every link too.

## What a restore does not bring back

- Edits made after the backup (at most a day of them): Time Travel covers the last 7 days of the old database while
  it exists, and the launcher's 导出 file is another copy of the live links.
- `request_log` holds a day of request IDs at most: a restored one is answered again only within a day of its
  first request, and the next write purges the older ones. A request repeated after that applies anew.
- `LinksBackup`'s own state and its run ledger are in no backup. In a new account the object starts its daily backup
  once the restore is done, and `getOpRun` answers `not_found` for an older run.
- The Worker, its secrets, the Custom Domain and the Access application are not data: `infra/` and `Links deploy`
  recreate them ([publication](../../docs/ci-cd.md#production-ordering-and-recovery)).

## Rehearsal

`worker/test/runtime/backup.test.ts` backs the app up on real D1 and R2, starts it once more with an empty database and
compares every table with the original row for row. The [rebuild drill](../../tools/rebuild-drill/README.md) does it for
the whole account, with Dropbox the only thing left (`tools/rebuild-drill/apps/links.ts`), and `bazel test
//links/faults:check` covers the job while R2, Storage or the machine fails. The committed path is
`bazel test //links:check`.

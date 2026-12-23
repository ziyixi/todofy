# Backup and restore

The links app's D1 database `links` holds the only copy of every short link, its kept revisions and the request IDs
of the last day. Two copies protect it: D1 Time Travel (30 days on Workers Paid) for a recent mistake, and the app's
own daily backup in its private R2 bucket `links-backups` for older points and a lost database.

## What the daily backup holds

Every table of `migrations/`, every row and every column (`worker/src/backup.ts`):

| Table | What it is |
| --- | --- |
| `links` | every link, deleted ones too until they are purged (key, target, path mode, visibility, description, tags, expiry, times, current revision, etag) |
| `link_revisions` | the content of each kept revision, the last 20 per link (undo and rollback) |
| `request_log` | the first answer of each mutation sent with a request ID, kept for a day (a repeat gets the same answer) |

Nothing is left out. wrangler's own `d1_migrations` is not copied: the manifest names the newest applied migration,
and a restore applies the migrations itself. The app keeps no click or visit data (a redirect writes nothing,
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
`trigger: manual`; the restore tool reads both kinds alike.

### Retention

After each new backup the newest 30 complete scheduled ones and the newest manual one are kept, and older complete
ones and every incomplete prefix older than the new one are deleted: a manual backup never takes one of the 30
places. A job never rewrites another backup and never deletes a prefix newer than its own; its last step, tried again
after a failure, may write its own manifest once more. One listing of `backups/` (1,000 objects a page, at most 10 pages)
finds every backup, its manifest and, in the manifest's custom metadata, whether it is a manual one. Retention is in the
code, not an R2 lifecycle rule: a stopped job never ages out the last good copies.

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
hand). The app has no maintenance mode and no switch that keeps automatic backups off: the bucket's binding is the only
one.

### What Home shows

The 短链接 tile is the app's Ops answer (`worker/src/ops.ts`, contracts/ops-v1): `backup_age_seconds` and
`last_backup_at` once a backup is complete, `backup_stale` (critical: no complete backup for 3 days, or 3 days after
the first step while there is none) and `backup_failed` (warning: the last job that ended failed, or the backup's object
did not answer; a later job, manual, retry or daily, keeps it while it runs, until a complete backup).
Its `capabilities` name `op_catalog`: the same entrypoint runs `backup_now` (above). Beside it Home probes
`/robots.txt` anonymously, so a broken Custom Domain or route shows on the same tile.

Owner edits continue while a job runs, so the copy is a fuzzy snapshot: an edit made meanwhile may or may not be in
it. The restore tool warns when the manifest's two change marks differ. The bucket holds every link, private ones
too: keep it private.

### Second copy

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`links`, `links-copies`; `@ziyixi/backup-kit`'s `backupHost` with the shared `@ziyixi/backup-copy`), so a loss of the account's R2
leaves a copy elsewhere ([second copies](../../docs/backup-second-copies.md)):

- After a backup completes, scheduled or manual, the LinksBackup object's Alarm copies it a bounded step at a time,
  after the backup's own step and never while a job runs: its parts table by table and the manifest last, each under its
  key in `links-backups`, never overwriting one. Steps, retries and failure codes are the package's
  ([Copying](../../packages/backup-copy/README.md#copying)).
- The 短链接 tile reports `second_copy_at_ms` and `second_copy_backup_at_ms` once a copy completed, and the warnings
  `second_copy_failed` (its code counted), `second_copy_missing` (files of the newest copy are gone or changed) and
  `second_copy_stale` (no copy of a backup from the last three days). Without the binding nothing is copied or reported.
  Its state is the object's key `second_copy`, beside the backup's: never in D1 or the bucket.
- Storage restores the newest copy into a scratch database every month and checks it against its manifest
  ([restore drills](../../storage/docs/restore-drill.md)).
- **New account.** Before its first copy the object checks the namespace (the package's
  [pull-back](../../packages/backup-copy/README.md#pull-back), state key `second_copy_pull`, kept out of backups
  like the copy's): when the bucket lacks the newest complete copy, as a new account's empty bucket does, it puts
  that copy back under the same keys, the manifest last, and points `latest.json` at it when the bucket has
  none, so the restore below finds it. Until Storage has restored itself and is connected to Dropbox it tries again every hour
  and `second_copy_failed` names what it waits for. On an account that has its bucket the check is one listing and ends
  `present`. Storage's [rolling retention](../../docs/backup-second-copies.md#rolling-retention) keeps the newest seven copies and the newest one a drill proved, and retires older ones into the namespace's trash for 14 days; for an older copy, download its `backups/<job start>/` into a bucket and restore as below.

## Recent mistake: Time Travel (within 30 days)

From `links/worker`, find the time just before the mistake and restore the database in place (the owner's decision;
it rewinds every link to that time):

```sh
npx wrangler d1 time-travel info DB --config ../wrangler.toml
npx wrangler d1 time-travel restore DB --timestamp <RFC 3339 time> --config ../wrangler.toml
```

## Full restore into a new database

`PRIV` is a private directory outside the repository, for example
an owner-controlled isolated recovery location. The files written there hold every link; delete them
afterwards.

1. Do not edit in the launcher until step 6. Redirects keep working from the old database meanwhile; nothing else
   writes to it.
2. From `links/worker`, create the new database: `npx wrangler d1 create links-restore`. It prints the new id.
3. From `links/`, download the newest backup. `download` reads `latest.json`, fetches the manifest and every part
   with `wrangler r2 object get` and checks each part's SHA-256, row count and columns against the manifest;
   `--backup backups/<job start>` picks an older one (the R2 dashboard lists the prefixes):
   ```sh
   node tools/backup-restore.ts download --out "$PRIV/restore" --remote
   ```
4. From `links/`, write the restore config, apply the migrations, load the rows and verify them:
   ```sh
   node tools/backup-restore.ts config --database-name links-restore --database-id <the new id> \
     --out "$PRIV/links-restore.toml"
   (cd worker && npx wrangler d1 migrations apply DB --remote --config "$PRIV/links-restore.toml")
   node tools/backup-restore.ts sql --in "$PRIV/restore" --out "$PRIV/links-restore.sql"
   (cd worker && npx wrangler d1 execute DB --remote --config "$PRIV/links-restore.toml" --file "$PRIV/links-restore.sql")
   node tools/backup-restore.ts verify --in "$PRIV/restore" --config "$PRIV/links-restore.toml" --remote
   ```
   `config` writes a config with only the new database's `DB` binding, the committed account and `links/migrations`
   by absolute path; it has no Worker. It refuses the production database's id or name, a path inside the repository
   and an existing file. Never copy `links/wrangler.toml` for this: its `database_id` is the live database. `sql`
   checks every part again and writes one `INSERT ... ON CONFLICT DO NOTHING` per row, so a re-run after a partial
   load is safe; it starts with a `WARN` line when the links changed while the backup ran. It leaves out, with a
   second `WARN` line, a revision newer than its link's row: an edit or a create made after the job read that row
   (the links table is read first), which the next edit or create of that key would otherwise collide with.
   `verify` checks that the backup's migration is applied and reads every table back in key order, 500 rows per
   query, comparing each row value for value with what `sql` loads; it prints `PASS` or `FAIL` per table
   (`differing=` counts rows that differ) and ends with `verify PASS`.
5. Switch the Worker to the new database. This step is not rehearsed, and a push alone does not do it: the
   release's preflight finds the live `DB` binding on the old id and stops (`STATEFUL_BINDING_CHANGED` needs a
   manual change).
   - Set the `links` entry of `[d1_databases]` in `config/resources.toml` to the new id, run
     `python3 tools/cloud-config/generate.py` (it rewrites `links/wrangler.toml` and the other copies of the id) and
     `python3 tools/service-catalog/inventory.py --generate` (Home's inventory), and commit all of it without pushing.
     The committed `database_name` stays `links`, because wrangler binds the database by its id.
   - From a clean checkout of that commit, deploy the links app once by hand as `tools/cloud-release/release.py`
     does, but without `--secrets-file`, so the Worker keeps its secrets:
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
     From `links/worker`, `npx wrangler deployments status --config ../wrangler.toml` names the version, and
     `npx wrangler versions view <that version> --config ../wrangler.toml` lists `DB` with the new id.
   - Push the commit to `main`. Its preflight now finds the binding it expects and releases the same code.
   - `infra/` still holds the old database as `cloudflare_d1_database.app["links"]`, so the reconcile
     reports the id difference, and the new database as unregistered, until the infra state is moved to
     it (the [bootstrap](../../tools/cloud-bootstrap/README.md)'s `--mode adopt` imports an existing id for an address
     the state lacks). Keep the old database until then.
6. Open the launcher (`https://s.ziyixi.science/_/`): it lists the restored links, 显示已删除 the deleted ones, and a
   link's history its kept revisions. A public link redirects anonymously.

Keep the old database until the restored one has run for a while, then delete it on purpose
(`npx wrangler d1 delete <old name>`); it holds every link too.

## What a restore does not bring back

- An edit made while the job ran whose link row the job had already read: its revision is left out (`sql` says how
  many), the link stays as the backup read it.
- Edits made after the backup (at most a day of them): Time Travel covers the last 30 days of the old database while
  it exists, and the launcher's 导出 file is another copy of the live links.
- `request_log` holds a day of request IDs at most: a restored one is answered again only within a day of its
  first request, and the next write purges the older ones. A request repeated after that applies anew.
- The backup job's own state is in no backup: without it (a new account) a new job starts at Home's next status call, or
  the owner's next visit, that arms the Alarm.
- The run ledger of manual backups lives in `LinksBackup`'s SQLite, not in D1, so it is in no backup: a restore into a
  new database keeps it as it is, and in another account it starts empty (`getOpRun` answers `not_found` for an older
  run). The app has no restore mode: a `backup_now` while the steps above run backs up the database the Worker still
  binds, moves `latest.json` to that copy and, being manual, deletes the older manual backup ([Retention](#retention)).
  Download the backup you restore from first, with `--backup backups/<job start>` when it is not the newest.
- The Worker, its secrets, the Custom Domain and the Access application are not data: `infra/` and Deploy
  recreate them ([publication](../../docs/ci-cd.md#production-ordering-and-recovery)). In another account, pass that account's bucket with
  `download --bucket <name>` and restore into its own new database the same way.

## Rehearse locally

The same commands work on a local copy: pass `--local --persist-to "$PRIV/d1"` in place of `--remote` to
`migrations apply`, `execute` and `verify`, and any new UUID as the database id; `download --local --persist-to <dir>`
reads a local bucket. `worker/test/runtime/backup.test.ts` runs the backup from the object's Alarm on real D1 and R2,
restores it into an empty database with the tool's own SQL and compares every table with the original row for row;
`bazel test //links/tools:check` covers the tool on synthetic data, and `bazel test //links/faults:check` the job while
R2, Storage or the machine fails.

The committed synthetic build/test path is `bazel test //links:check`. Runtime backup/restore tests and tool checks are selected as leaves from that facade; remote recovery commands above are separate authorized operator work.

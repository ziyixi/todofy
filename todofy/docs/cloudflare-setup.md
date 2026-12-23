# Todofy setup and recovery

The root [rebuild guide](../../docs/rebuild.md) owns first-account/bootstrap steps. Use its public profile, resource
exporter and gated infrastructure flow; do not create a second set of D1/R2/Access resources manually.

## Configuration

`wrangler.toml` owns the private TypeScript core and D1/backups bindings. `gateway/wrangler.toml` owns public hosts, Access,
assets and cron. Generated identities come from the root public cloud/resource configuration. The core has no public
route. The owner host is behind Access; hooks hosts use their own machine credentials and must not redirect to Access.

GitHub's production environment is main-only and requires `CI gate`. Deployment injects the explicit
`TODOFY_MAINTENANCE_MODE` and `TODOFY_PROCESSING_PAUSED` variables and the selected source SHA. The gateway receives
owner identity through its declared Worker secret map. Provider connections stay only in Model Router.

The gateway's machine interface uses the existing webhook token digest and report Basic credential digest. Their
names and optional rotation inputs are declared in [app.toml](../app.toml). Configure them through the owner secret
flow, not source files or printed command arguments. A missing digest refuses that interface; it does not open it.

## Publication and checks

```sh
bazel test //todofy:check
bazel build //todofy
```

Actions verifies and stages the compiled artifact, runs hostname guards, applies migrations, deploys core then
gateway and checks actual identity, machine-path behavior and Access. The main reconcile must also pass. See
[CI/CD](ci-cd.md). Never run a bare production deploy or apply a recovery SQL file against the production config.

The gateway's DO migration tags are published storage history. Keep them on reverts; do not resurrect retired
coordinators or let two writers share one D1. Historical migration decisions remain in Git, while current transport
and storage boundaries are in the [gateway contract](gateway-contract.md).

## 7. Backups and restore

The core backs D1 up to the private bucket `todofy-backups` every day at 10:00 UTC: the declared job `todofy-backup`
(`app.toml`; [docs/jobs.md](../../docs/jobs.md)) on the apps' shared backup host
([packages/backup-kit](../../packages/backup-kit/README.md)). `worker/src/runtime/backup.ts` holds what is Todofy's:
the tables, how long a backup holds the ledger still, and when the guard puts it off. The owner UI's health page shows
the last one. A backup is `backups/<job start>/<table>/<n>.ndjson.gz` plus `manifest.json`, written last (tables,
columns, row counts, SHA-256 per part, schema version from `d1_migrations`); a prefix without a manifest is incomplete.
Every table is in it, `legacy_mail_text` included. The newest 42 complete backups are kept, six weeks of them.

While a backup runs (a few minutes; a try ends after 30) mail processing waits and owner writes answer 503; webhooks
are still accepted. After three failed steps in a row, or when its time is up, the job is tried again an hour later, for
24 hours; `backup_stale` is raised after 3 days without a complete backup. An ops guard (`shed`) holds a new backup back
for at most 36 hours since the last complete one. An object that lost its state backs up at once.

The newest complete backup also goes to Dropbox, through Storage's `BackupObjects` binding `BACKUP_COPIES` (props
`todofy`, `todofy-copies`), so a loss of the account's R2 leaves a copy elsewhere: the shared host copies it part by part,
the manifest last, in alarm invocations that run no summary or run step, never while a backup holds the ledger
([second copies](../../docs/backup-second-copies.md), which also say how long
[the copies stay](../../docs/backup-second-copies.md#rolling-retention)). The state of the backup and of its copy is in
the object's key-value store, which no backup holds. On a new account the host
[puts the newest copy back](../../packages/backup-copy/README.md#pull-back) into the empty bucket.
The coordinator then restores the ledger automatically.

Rows that D1 retention deletes (legacy text by `expires_at` or `LEGACY_TEXT_RETENTION_DAYS`, reports after 90 days,
owner actions after 180, the hours of failed logins after 30; never a summary, which only the owner deletes) stay in
the backups made before the deletion until those rotate out: about 6 weeks while backups succeed, longer while they
fail. A restore brings such rows back; the next daily retention tick deletes the ones whose time has passed again.
The same holds for the summaries the owner deletes in Tasks' Mail
([mail-api.md](mail-api.md#writes-without-receipts)); a restore brings those back too.

Summaries are the one table that now only grows by itself: about 100 rows a day of a few KB (the subject, a
summary of up to 64 KiB, usually 1-3 KB, and the brief) is roughly 40-70 MB a year in a database it shares with
`mail_events` and the rest. Deleting a mail in Tasks' Mail deletes its summary; a mail
converted to a task, or whose task is deleted, keeps its row. Home raises `d1_storage_high` when the database passes the
`max_gb` that [app.toml](../app.toml) declares for it.

Backups consume the account's shared D1/R2 allowance. Use Home's observed usage rather than old volume forecasts.
For a recent mistake, D1 Time Travel is the first option; complete backups cover older points or a lost database.
They contain no provider key or DO runtime state. The coordinator detects a restored metrics cursor and resumes
from a valid row rather than assuming the old database's row IDs still apply. Home's operation runs
(`retry_stuck_events`, `pause_processing`) are such state too: their ledger and `pause_processing`'s hold stay in the
object, a restore neither brings them back nor clears them, and under maintenance a new run is refused and an
unfinished one ends `failed`/`maintenance`. `TODOFY_PROCESSING_PAUSED` stays the hold a restore relies on: the
operation's hold only adds to it.

### Automatic recovery of an empty ledger

The gateway's cron wakes the coordinator. A first request can also trigger recovery. On a new account connect
Dropbox in Storage. The [D1 host](../../packages/backup-kit/README.md) waits while Storage is restoring or
reports that Dropbox is disconnected. After an hour without any reply it permits new writes but keeps looking
for a backup while the database remains empty. A copy that fails verification keeps the ledger closed.

- The release applies the migrations. Recovery checks the root manifest and records its prefix in
  `restore_running` only if a D1 transaction finds no existing rows. It checks each part's SHA-256, compares
  the loaded values with their original rows and checks table counts. The D1 marker identifies the same backup
  even if the object loses its own progress.
- A known table removed by migrations 0012 through 0015 is skipped only if the removal was applied after the
  saved migration. Older model settings receive the exact rewrite from 0017 before the marker is removed.
  Retired task tables stay retired.
- During recovery the core rejects ingestion with HTTP 503. Mail Hero keeps those deliveries for retry.
  Owner and Mail calls cannot see partial rows. Reports, login counters, recovery of interrupted summaries
  and housekeeping wait. Home reports maintenance and can still control the guard. Deployment maintenance
  stops the alarm loop including restoration. A processing pause leaves restoration enabled and holds summaries.
- Check that maintenance clears and the ledger is available. The local workerd cases in
  `tests/runtime/test_backup.py` compare every D1 row and cover a corrupt part, lost object state and an older
  root manifest. The [account drill](../../tools/rebuild-drill/README.md) tests duplicate deliveries, conflicting
  payloads and owner receipts with a synthetic Dropbox.

### Restoring a named backup separately

The existing tool can inspect and verify an older backup in another empty database. For local rehearsals
use `--local --persist-to <dir>`. The bucket's `latest.json` names the newest backup (e.g. `backups/2026-10-04T100002Z/`), and the R2
dashboard lists the others:

```sh
npx wrangler d1 create todofy-restore        # prints the new database's id
restore_config=<a path outside the repo>/todofy-restore.toml
python3 tools/backup_restore.py restore-config --database-name todofy-restore \
  --database-id <the new id> --out "$restore_config"
python3 tools/backup_restore.py download --backup backups/<job start> --out restore/ --remote
python3 tools/backup_restore.py sql --in restore/ --out restore/restore.sql
npx wrangler d1 migrations apply DB --remote --config "$restore_config"
npx wrangler d1 execute DB --remote --config "$restore_config" --file restore/restore.sql
python3 tools/backup_restore.py verify --in restore/ --db DB --remote --config "$restore_config"
```

`restore-config` writes a config with only the new database's `DB` binding, the committed account and
this checkout's `migrations/` by absolute path; it has no Worker, so nothing can be deployed with it. It
refuses the production database's id or name, a path inside the repository and an existing file. Never
copy `wrangler.toml` for a restore: it is production, so its `database_id` is the live database (the
restore SQL would go into production), and its relative `migrations_dir` fails outside `todofy/`.

`download` checks every part against the manifest's SHA-256 and row counts, `sql` checks them again,
and `verify` compares the restored row counts with the manifest and checks that the backup's migration
is applied. `migrations apply` applies every migration in the current tree, which may be newer than the
backup; that is fine because the restore SQL names its columns, leaves out the tables a later migration dropped
(`SKIP <table> (retired)`) and ends with the later rewrites of stored values the tool knows (`ROW_REWRITES`), and
`verify` then reports `PASS schema_version <backup's> (later migrations applied: ...)`. One caveat: any other
later migration that rewrites existing rows (a backfill) does not run on rows restored after it. If one
exists, check out the commit whose newest migration matches the manifest's `schema_version`, apply
migrations and restore there, then apply the remaining migrations from the current tree.
`--no-legacy-text` (on all three commands) leaves the imported mail text out.

The `restore/` files hold mail content: keep them owner-only and delete them afterwards.

An automatic restore never replaces a populated database. To switch bindings, get explicit owner approval and
use the [approved recovery and release path](../../docs/ci-cd.md#production-ordering-and-recovery) under maintenance.
Reconcile the declared infrastructure and keep only one [coordinator](gateway-contract.md#4-storage-and-lifecycle)
attached to the restored ledger. Verify the replacement before lifting maintenance. Retain the original until the
result is confirmed.

Mail Hero redelivers what it held during maintenance. An event acknowledged after the backup was taken can
be absent from the restored database. Compare acknowledged deliveries with the retained ledger before taking
further action. Check the 事件 page for interrupted work. A `summarizing` row resumes under the normal crash rules.

The object keeps its own state across the switch: budgets and tick times stay; the metrics cursor
notices the other database and restarts, so the switch day and the days back to the last written one
show "未记录" in the trends. The same happens after a D1 Time Travel restore in place.

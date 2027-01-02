# Backup and restore

Tasks' D1 holds the only copy of every task, project and completion. Two copies protect it: D1 Time Travel
(30 days on Workers Paid) for a recent mistake, and Tasks' own daily backup in its private R2 bucket `tasks-backups`
for older points and a lost database, copied on to Dropbox ([below](#second-copy)). Home can also ask for one manual
backup a day ([below](#manual-backup-backup_now)).

## What the daily backup holds

The `TaskJobs` object (`worker/src/jobs.ts`) runs the shared daily backup
([`@ziyixi/backup-kit`](../../packages/backup-kit/README.md#the-whole-backup-backuphost)) every day at 10:00 UTC (its
`[[jobs]]` row in `app.toml`; [docs/jobs.md](../../docs/jobs.md)), a missed day made up, and at once in an object that
never ran it. `worker/src/backup.ts` says what is Tasks' own: the tables and how many copies stay. It needs no cron,
secret, credential or binding to another app; "Infra apply" created the bucket (`infra/storage.tf`).

- Each job writes under its own prefix, named after the second it started:
  `backups/<job start>/<table>/<n>.ndjson.gz` (one JSON array per row, in the manifest's column order) and
  `backups/<job start>/manifest.json`, written after every part. The manifest (format `tasks-d1-backup-v1`) has a
  `tasks` section: the applied migration, Tasks' change sequence when the job planned and when it ended, and each
  table with its columns, key, row count and the SHA-256 of every part. Then `latest.json` names the new backup.
- Every table a restore needs is included (`BACKUP_TABLES`): projects, sections, labels, filters, tasks with their
  planning columns, dependencies, completions and request receipts; the Goals tables; Plan's weekly goals, lane
  orders and moved weekly reset; Focus's day queues, time records and timer; the mail categories, the GTD days, the weekly commitments and
  reviews, TaskInbox's routes and daily counts, and reminder preferences. The restore rebuilds `task_labels`
  and starts a new change feed. Device subscriptions, push keys and the jobs object's own clock stay local.
- A job runs in steps a second apart, each at most 4 MiB of rows stored as one part per table, then the manifest. A
  failed step runs again a minute later from the parts stored so far; three failed steps in a row fail the try; the
  next one starts over an hour later, until the next day's backup takes its place.
- After each new backup the newest 42 complete daily ones stay (six weeks), with the newest manual one and the one the
  newest passed restore drill proved. Every other complete backup and every incomplete prefix older than the new one
  are deleted. A job never rewrites another backup; its last step, tried again after a failure, may write its own
  manifest once more.
- Home's Tasks tile shows the last backup's age (`backup_age_seconds`), and raises `backup_stale` (no
  complete backup for 3 days) and `backup_failed` (the last job failed).

Owner edits continue while a job runs (about a minute), so the copy is a fuzzy snapshot: an edit made meanwhile may
or may not be in it. The manual restore tool warns when the manifest's two change sequences differ, and it refuses a backup
whose live rows reference rows it lacks. The bucket holds task content: keep it private.

## Manual backup (`backup_now`)

Home reaches the operations `backup_now` and `backup_verify` (`tasks/app.toml` `[[operations]]`) through Tasks' Ops
entrypoint, which answers ops.catalog.v1. The run ledger (`op_runs`) is the jobs object's SQLite, beside the backup's
state, not D1: no backup holds it, a restore leaves it alone, and it keeps a started run 30 days and a refused one a day.

`backup_now` starts the same job as the daily backup, at once from the jobs object's Alarm:

- It writes under `backups/<job start>/` like a daily one, then `latest.json` names it. Its manifest object's R2 metadata
  says `trigger: manual`; only the newest manual backup is kept, beside the daily ones, and it never moves the daily
  schedule. Until 2026-12 manual backups were kept apart under `manual/`; nothing writes or deletes that prefix now.
- Nothing pauses: owner edits, Plan, Focus, Mail and TaskInbox go on, and an edit made meanwhile may or may not be in
  the copy. A complete manual backup counts as the last backup, so `backup_stale` and `backup_failed` clear; a failed
  one ends its run `failed` and raises `backup_failed`, as a failed daily job does. Either way the daily schedule and
  its retries stay as they were.
- It is refused (never started, and not counted) with `invalid_argument` for a target or an until,
  `backup_unconfigured` without the bucket (then Tasks makes no backup at all), `daily_cap` once a run started this
  UTC day (a failed one included), `busy` while a daily or manual job or a verification runs, and `recent_backup` when a
  complete backup finished less than 20 hours ago.
- A run reads `queued` until its job planned, `running` until it ends, then `succeeded` with the counters `rows`,
  `parts` and `bytes`, or `failed`. Without the bucket's binding a stored job waits for it, and its run reads `failed`
  (`backup_unconfigured`).

## Verification (`backup_verify`)

Home's operation `backup_verify` checks that the newest complete backup still reads back as its manifest says, without
restoring it. It runs in the jobs object, so no content leaves Tasks, and it creates and deletes nothing. The steps,
their bounds and the codes are the kit's ([verification](../../packages/backup-kit/README.md#verification-backup_verify)):
every part must exist and match the manifest's size, SHA-256 and row count.

- It is refused with `invalid_argument` for a target or an until, `backup_unconfigured` without the bucket,
  `backup_missing` before the first complete backup, `daily_cap` once a run started this UTC day, and `busy` while a
  backup job or another verification runs.
- Home's Tasks status then reports `backup_verify_at_ms` (when it ended), `backup_verify_ok` (1 or 0) and
  `backup_verify_backup_at_ms` (when the checked backup completed, as `last_backup_at` reported it), and while the last
  verification failed the warning `backup_verify_failed`, whose metrics count each problem by its code. The result
  stays in the jobs object (`verify`, beside the backup's state) until the next verification ends.

A passed verification shows that the backup's parts are intact and complete, not that a restore succeeds. Storage's
monthly [restore drill](../../storage/docs/restore-drill.md) also loads every row of the newest second copy, into scratch
tables without Tasks' schema. The [local tests](#rehearse-locally) exercise both application recovery and the
manual tool on synthetic data.

## Second copy

The newest complete backup, daily or manual, also goes to Dropbox, through Storage's `BackupObjects` binding
`BACKUP_COPIES` (props `tasks`, `tasks-copies`), so a loss of the account's R2 leaves a copy elsewhere. The jobs object's
Alarm copies it under its keys in `tasks-backups`, the manifest last, never while a backup job runs. The shared
[`@ziyixi/backup-copy`](../../packages/backup-copy/README.md) has the steps, retries and codes, and
[second copies](../../docs/backup-second-copies.md) the layout and which older copies stay.

- The jobs object's status reports `second_copy`: `not_configured` (no binding), `waiting`, `copying`, `ok` or `failed`
  with its code. Home's Tasks status reports `second_copy_at_ms` and `second_copy_backup_at_ms` once a copy completed,
  and `second_copy_failed` (its code counted), `second_copy_stale` (no copy of a backup from the last three
  days) and `second_copy_missing` (a check found the newest copy no longer whole). Its state is the jobs object's key
  `second_copy`, never in D1.
- **New account.** Before its first copy the object checks the namespace (the package's
  [pull-back](../../packages/backup-copy/README.md#pull-back)): when the new bucket lacks the newest complete copy, it
  puts that copy back under the same keys for [automatic recovery](#automatic-account-recovery).
- For an older copy, download its `backups/<job start>/` into a bucket and restore as below. The copies older releases
  kept under `manual/` stay.

## Automatic account recovery

On a new account, apply the normal migrations and connect Storage to Dropbox. TaskJobs uses the latest complete
backup to restore a database that contains only migration defaults. A database with application data remains in
service. A restore marker keeps a partially restored database closed across restarts.

During recovery, Home reports maintenance. Authenticated Tasks requests return `503 RESTORE_RUNNING`, TaskInbox
answers `unavailable`, and scheduled writes wait. Retry a write with its original request ID. The Mail proxy keeps
working and still checks its caller. No empty replacement backup can supersede a pending restore.

The restore verifies the parts, checks the loaded rows and rebuilds the task-to-label index. Edits made during the
copy can leave a task without its project, parent, section, label or goal reference. A task with a missing project
returns to Inbox. A step with a missing parent becomes a task. Other broken references are cleared on live rows.
The new change feed starts beyond the saved sequence so existing clients can see later edits. Completion history
and request receipts are restored separately.

The daily GTD counts run at 06:00 in the account's time zone. When those counts were taken after the backup,
recovery on that same day computes both scopes again. The oldest open task's age and the 24-hour closure count
then reflect the new collection time. If recovery starts on a later local day, that past day's two counts are
absent. Every earlier day present in the copy keeps its original counts and timestamp.

A copy from before `0019_commitment_reset.sql` has no moved weekly reset: the resets are on Sundays.

A copy from before `0015_reminder_settings.sql` lacks reminder preferences. An existing jobs object transfers its
previous preferences once without overwriting a restored row. With neither source the app uses its defaults.
A new account creates a new push key. Reopen Tasks on subscribed devices and check their notification settings.

For a deliberately selected older copy or the earlier combined backup format, use the [manual restore](#full-restore-into-a-new-database)
on a separate database. Follow the authorization requirements before any production work.

## Recent mistake: Time Travel (within 30 days)

From `tasks/worker`, find the time just before the mistake and restore the database in place:

```sh
npx wrangler d1 time-travel info DB --config ../wrangler.toml
npx wrangler d1 time-travel restore DB --timestamp <RFC 3339 time> --config ../wrangler.toml
```

## Full restore into a new database

`PRIV` is a private directory outside the repository, for example
`mkdir -m 700 ~/.local/share/tasks-restore && PRIV=$_`. The files written there hold task content; delete them
afterwards.

1. Do not edit in Tasks or Plan until step 7. No other writer needs pausing: 自动化 retries its frozen
   requests, and the GTD day is idempotent. A task a machine writer creates before the switch is in the old database only.
2. From `tasks/worker`, create the new database: `npx wrangler d1 create tasks-restore`. It prints the new id.
3. From `tasks/`, download the newest backup. `download` reads `latest.json`, fetches the manifest and every part with
   `wrangler r2 object get` and checks each against the manifest; `--backup backups/<job start>` picks an older
   one (the R2 dashboard lists the prefixes). A backup made after the mistake, daily or manual, holds it too: pick one
   from before it by its prefix. A part deleted meanwhile (the oldest backup after a new one, the last manual one after
   a `backup_now`) stops it with `wrangler r2 object get failed`, and you then choose again:
   ```sh
   node tools/backup-restore.ts download --out "$PRIV/restore" --remote
   ```
4. From `tasks/`, write the restore config, apply the migrations, load the rows and verify the counts:
   ```sh
   node tools/backup-restore.ts config --database-name tasks-restore --database-id <the new id> \
     --out "$PRIV/tasks-restore.toml"
   (cd worker && npx wrangler d1 migrations apply DB --remote --config "$PRIV/tasks-restore.toml")
   node tools/backup-restore.ts sql --in "$PRIV/restore" --out "$PRIV/tasks-restore.sql"
   (cd worker && npx wrangler d1 execute DB --remote --config "$PRIV/tasks-restore.toml" --file "$PRIV/tasks-restore.sql")
   node tools/backup-restore.ts verify --in "$PRIV/restore" --config "$PRIV/tasks-restore.toml" --remote
   ```
   `config` writes a config with only the new database's `DB` binding, the committed account and
   `tasks/migrations` by absolute path; it has no Worker. It refuses the production database's id or name, a
   path inside the repository and an existing file. Never copy `tasks/wrangler.toml` for this: its
   `database_id` is the live database. `sql` checks every part again and writes one
   `INSERT ... ON CONFLICT DO NOTHING` per row, parents first, so a re-run after a partial load is safe. Triggers
   rebuild `task_labels`, `project_archived` and the change feed. The backed-up timer, lane orders, mail
   categories and reporting start replace the rows the migrations seed. A backup made before a migration restores what
   that migration added as migrated: `sql` names the missing tables in a `NOTE` line, and `verify` expects them empty,
   with their seeded rows. The tool's header says what each migration added.
   `verify` ends with `verify PASS`.
5. Switch the Tasks Worker to the new database. This step is not rehearsed, and a push alone does not do it:
   the release's preflight finds the live `DB` binding on the old id and stops (`STATEFUL_BINDING_CHANGED`
   needs a manual change).
   - Set the `tasks` entry of `[d1_databases]` in `config/resources.toml` to the new id, run
     `python3 tools/cloud-config/generate.py` (it rewrites `tasks/wrangler.toml` and the other copies of the id) and
     `python3 tools/service-catalog/inventory.py --generate` (Home's inventory), and commit all of it without pushing.
     The committed `database_name` stays `tasks`, because wrangler binds the database by its id.
   - From a clean checkout of that commit, deploy Tasks once by hand as `tools/cloud-release/release.py`
     does, but without `--secrets-file`, so the Worker keeps its secrets:
     ```sh
     pnpm install --frozen-lockfile --ignore-scripts
     source_sha=$(git rev-parse HEAD)
     source_tree=$(git rev-parse 'HEAD^{tree}')
     bazel build //tasks --stamp --embed_label="$source_tree"
     archive=$(bazel cquery //tasks --stamp --embed_label="$source_tree" --output=files)
     mkdir "$PRIV/compiled-tasks"
     tar -xzf "$archive" -C "$PRIV/compiled-tasks"
     node tools/cf-guard/cf-guard.mjs --config tasks/wrangler.toml
     (cd tasks/worker && GITHUB_SHA="$source_sha" BUILD_SOURCE_TREE="$source_tree" node ../deploy/deploy-vars.mjs exec -- \
       npx --no-install wrangler deploy "$PRIV/compiled-tasks/worker/index.js" --no-bundle \
       --config ../wrangler.toml --assets "$PRIV/compiled-tasks/web/dist")
     ```
     From `tasks/worker`, `npx wrangler deployments status --config ../wrangler.toml` names the version, and
     `npx wrangler versions view <that version> --config ../wrangler.toml` lists `DB` with the new id. Go on
     to step 6 only then.
   - Push the commit to `main`. Its preflight now finds the binding it expects and releases the same code.
   - `infra/` still holds the old database as `cloudflare_d1_database.app["tasks"]`, so the reconcile
     reports the id difference, and the new database as unregistered, until the infra state is moved to
     it (the [bootstrap](../../tools/cloud-bootstrap/README.md)'s `--mode adopt` imports an existing id for an address
     the state lacks). Keep the old database until then.
6. Open Plan: the restored tasks carry their planning facts and dependencies. Mail links of tasks created after
   the backup point at tasks the restored database lacks; converting such a Mail item creates a new Inbox task.
7. Open Mail and GTD: Mail lists the pending mail and the categories, and GTD the restored completions and time.
8. Open Focus. The timer comes back as it was backed up: a session that was running then still runs, counting from
   then (at most 4 hours, or its pomodoro's length). Stop it, then fix the new record's minutes if needed.

Keep the old database until the restored one has run for a while, then delete it on purpose
(`npx wrangler d1 delete <old name>`); it holds task content too.

## Rehearse locally

Run `bazel test //tools/rebuild-drill:drill` to exercise the automatic path on a synthetic account. The drill checks
a multi-page task list and every backed-up table after the old account is gone. It also verifies task completion,
editing, request replay, a cursor retained from the old account and a fresh device key.

The same commands work on a local copy: pass `--local --persist-to "$PRIV/d1"` in place of `--remote` to
`migrations apply`, `execute` and `verify`, and any new UUID as the database id; `download --local --persist-to <dir>`
reads a local bucket. `tasks/worker/test/runtime/backup.test.ts` runs a real backup from the jobs object,
downloads it with wrangler, restores it into a new local D1 and compares it row for row; `bazel test //tasks/tools:backup_restore_test` covers the tool on synthetic data, in both manifest formats.

## One-time Todoist import

On 2026-10-17 the owner's Todoist account was imported once into the empty database and compared with its source
([verification](verification.md)). What it left in the rows:

- Projects, sections, labels, filters and tasks keep their Todoist IDs. A label that only old completions still named
  got the ID `imported-label-<SHA-256 of its name>`.
- Imported completions have `imported = 1`. They are history only: a task's count is `completed_base_count`, the
  count Todoist gave, plus its completions made in Tasks.
- `requests` holds one row `native-import` with the snapshot's digest.

The exporter, the generator, their tests and their guide were then deleted;
`git log -- tasks/tools/todoist-export.mjs tasks/docs/import.md` finds them.

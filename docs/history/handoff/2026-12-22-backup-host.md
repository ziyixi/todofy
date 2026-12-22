# One shared host for an app's whole backup; Links, Tasks, Personal MCP and Home on it

Branch: claude/project-thread-zsgia4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `@ziyixi/backup-kit/host` ([README](../../../packages/backup-kit/README.md#the-whole-backup-backuphost)): the daily job,
  the second copy, the check of the newest backup, the operations `backup_now` and `backup_verify` and what the status
  says of them, behind `due()` and `step(now)`. An app names what it backs up and its bindings.
- Links, Tasks, Personal MCP and Home run on it. Their own runners, second-copy modules, checks and the tests of those copies are deleted.
- `d1Backup` also reads by rowid (`order`), and a source may keep more than 30 backups (`keep`).

## What changed for Tasks

- It keeps the newest 42 daily backups instead of the newest 7 and one for each of 6 ISO weeks, and the one a restore
  drill proved. A manual backup is written under `backups/` with the R2 metadata `trigger: manual`; the last one under
  `manual/` stays where it is and nothing reads or deletes it any more.
- A failed job starts again an hour later instead of six. `backup_now` counts `rows`, `parts` and `bytes`.
- Each read of the status has a limit of 5 seconds, so a silent database or jobs object is named instead of hanging Home.

## What changed for Personal MCP

- The format, the daily start at 05:23 UTC and the object names stay. No backup starts while a restore is unfinished; one
  starts at once when it is done.

## What changed for Home

- One Alarm takes the steps of the backup that are due together (a job's step, else the check's and the second copy's);
  they had an Alarm each. The restore drill and the operation queue still never share one with them.
- A tick also arms an Alarm that is later than a backup or a check due, not only later than a copy due.
- The runs of `backup_verify` stay in Home's operation queue, so the host keeps no `op_runs` table in HomeState.

## Evidence

- Restore drill with the bundle of the last release and the new one on the same storage, 12,000 synthetic tasks, every
  restore with `tasks/tools/backup-restore.ts` and wrangler into a new database, `verify PASS` and each of the 23 tables
  equal to the source row for row: the old daily and the old manual backup; a backup the old code began, was killed in
  and the new code finished; the new code's next daily backup.
- The new code kept the old state: the same last backup and second copy in the status, `backup_verify` passed on the old
  backup, no object was copied twice and no old backup was deleted.

- Personal MCP, the same drill on the real store schema with synthetic rows: a backup the old code began and the new code
  finished (20,111 rows of 23 tables and 3 keys), the old daily and the old manual backup, and the new code's next daily
  one were each restored into an empty object and equal row for row. The old code also restores a backup of the new code,
  so a rollback works. The second copy copied nothing twice and lost nothing.

- Home, the same drill on HomeState's schema with synthetic rows: a backup the old code began and the new code finished
  (3,508 rows), the old daily backup and the new code's next one, each restored into an empty object and equal in every
  table; a check the old code began ended under the new code; the status and the conditions stayed the same; nothing was
  copied twice; and the old code restores a backup of the new code.

## After the release

- Tasks' status on Home: `last_backup_at` stays, the next daily backup comes at 10:00 UTC, its second copy follows.
- Personal MCP's status on Home: `last_backup_at` stays, the next daily backup comes at 05:23 UTC, its second copy follows.
- Home's own `last_backup_at` stays on its backup page, the next daily backup comes at 05:47 UTC, its second copy follows.
- One orphan prefix `manual/<job start>/` stays in `tasks-backups`.

## Next

- The other apps' second-copy modules move to the host.
- The clock in `job.ts` is replaced by the jobs plugin.

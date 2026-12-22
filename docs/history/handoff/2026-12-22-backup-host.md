# One shared host for an app's whole backup; Links and Tasks on it

Branch: claude/project-thread-zsgia4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `@ziyixi/backup-kit/host` ([README](../../../packages/backup-kit/README.md#the-whole-backup-backuphost)): the daily job,
  the second copy, the check of the newest backup, the operations `backup_now` and `backup_verify` and what the status
  says of them, behind `due()` and `step(now)`. An app names what it backs up and its bindings.
- Links and Tasks run on it. Their own runners, second-copy modules, checks and the tests of those copies are deleted.
- `d1Backup` also reads by rowid (`order`), and a source may keep more than 30 backups (`keep`).

## What changed for Tasks

- It keeps the newest 42 daily backups instead of the newest 7 and one for each of 6 ISO weeks, and the one a restore
  drill proved. A manual backup is written under `backups/` with the R2 metadata `trigger: manual`; the last one under
  `manual/` stays where it is and nothing reads or deletes it any more.
- A failed job starts again an hour later instead of six. `backup_now` counts `rows`, `parts` and `bytes`.
- Each read of the status has a limit of 5 seconds, so a silent database or jobs object is named instead of hanging Home.

## Evidence

- Restore drill with the bundle of the last release and the new one on the same storage, 12,000 synthetic tasks, every
  restore with `tasks/tools/backup-restore.ts` and wrangler into a new database, `verify PASS` and each of the 23 tables
  equal to the source row for row: the old daily and the old manual backup; a backup the old code began, was killed in
  and the new code finished; the new code's next daily backup.
- The new code kept the old state: the same last backup and second copy in the status, `backup_verify` passed on the old
  backup, no object was copied twice and no old backup was deleted.

## After the release

- Tasks' status on Home: `last_backup_at` stays, the next daily backup comes at 10:00 UTC, its second copy follows.
- One orphan prefix `manual/<job start>/` stays in `tasks-backups`.

## Next

- Personal MCP's and Home's check of the newest backup, and the other apps' second-copy modules, move to the host.
- The clock in `job.ts` is replaced by the jobs plugin.

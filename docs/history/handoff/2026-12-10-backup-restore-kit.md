# Shared restore engine with a drill mode for the Durable Object apps

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- `packages/backup-kit/src/restore.ts`: `sqlRestore(backup, config)`, the restore Personal MCP wrote first and Home and
  Storage copied (about 870 lines across the three), bound to the app's `sqlBackup` (format, schema version, rowid or
  key order, row filters, no-data rows, Personal MCP's KV family). The config adds what is each app's: `unbound` (the
  step's code without a bucket), `verify` (Personal MCP's delivery totals) and `finish` (Home's attention and item
  number gaps and lost queue runs; Personal MCP's event source marks and Work number and etag gaps). Bounds, codes,
  step order, the byte-for-byte read back, the verification, the AUTOINCREMENT sequences and the KV state under
  `restore` are what the apps had.
  - Refusals: `invalid_backup`, `backup_not_found`, `backup_unreadable`, `backup_unsupported` (with the table when one
    is missing or lacks a column), `store_not_empty`, `restore_running`. A missing table or column is answered before
    a part outside the backup, as before.
  - States written before the kit read the same: Personal MCP's `families` and `next.family`, Storage's backup time in
    milliseconds (now the manifest's string, as Home and Personal MCP kept it).
  - `restoreDue(storage, now)`: now while a restore runs, never while one is unfinished, null without one. Home's and
    Personal MCP's Alarm scheduling use it; Storage already went by `restoreUnfinished`.
  - Drill mode (`startRestore(..., { drill: true })`): the same restore into a scratch object of the app's class; its
    end, passed or failed, empties the scratch (every table, again while triggers refill one, and every KV key) in
    the same step and keeps only the state with its verification. A drill state never counts as finished, so the
    scratch never serves, backs up or runs the app's work; the next drill starts over it.
- The three apps' `worker/src/restore.ts` keep their entries and answers: Home's and Storage's RestoreBackup refusals
  (`backup_unreadable` answers as `backup_unsupported`, as before), Personal MCP's `POST /owner/restore` statuses,
  errors and messages, and each view. Each app's `backup.ts` exports its job as `backupJob`.
- `packages/backup-kit/test/restore.test.ts` restores backups the shared job wrote, by rowid with the KV family and by
  key with a row filter, and pins the refusals, retries, the step bounds, a failed count, the hooks, a drill's end and
  old states. The fakes moved to `test/helpers.ts` (shared with `write.test.ts`).
- Docs: the kit README's restore section; the three apps' `docs/backup.md` name the shared engine. Shared-code
  baseline 2,385 to 2,046 source lines.

## Next

Carried by the next branch's own handoff:

- No app runs a drill yet: wiring one (a scratch object per app that runs only restore steps in its Alarm, and the
  monthly operation that starts it and reads its state) is the migration work's per-app drill, which calls this mode.
- C2 continues: the D1 backup jobs (Tasks, Links) and Mailsort's and Watch's jobs take the kit's leaf steps.

## Merge order and checks

- Merge after the first backup-kit PR. Releases Home, Personal MCP and Storage (their Worker sources change).
- After release: the next daily backups (Personal MCP 05:23, Home 05:47, Storage 06:13 UTC) end `ok`, and each app's
  backup status still shows its last restore, if any, as before.

# Home: new stores take production's backups again

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- Home's first own restore drill (#418) failed `backup_unsupported`: production's `canary_runs` still has
  `canary_id`, which an ALTER added in 2026-09 and a 2026-10-05 cleanup stopped creating (unused), so every backup
  names a column a new store lacked and no backup could restore into a new store. `worker/src/state.ts` SCHEMA creates
  the column again (last, as the ALTER did), so every kept backup restores.
- `dashboard/docs/backup.md` "Restore drill" records the finding and the rule (a column a store keeps stays in SCHEMA
  while a backup may hold it).

## Tests

- `test/restore.test.ts`: a store shaped like production's (the earlier CREATE, then the ALTER) backs up and restores
  into a new store row for row; `test/runtime/backup.test.ts` expects the manifest's `canary_runs` columns with it.

## After release

- `handoff/own-restore-drills-followup.md`: Home's drill retries a day after its failure and should pass.

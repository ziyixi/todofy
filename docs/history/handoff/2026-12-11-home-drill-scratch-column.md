# Home: stores made without canary_id get it at their start

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-11

## Done

- Home's restore drill retry (2026-12-11) failed `backup_unsupported` again after #433: the drill's scratch object
  keeps its tables between drills, and its `canary_runs` was made on 2026-12-10 from the SCHEMA without `canary_id`.
  CREATE TABLE IF NOT EXISTS adds no column to an existing table, so the restore still found a backup column the
  target lacked.
- `worker/src/state.ts` `migrateCanaryId` adds the column (the same ALTER as the 2026-09 one) at every store's start
  when it is missing, so the scratch, and any other store made between 2026-10-05 and 2026-12-10, matches SCHEMA.
- `dashboard/docs/backup.md` "Restore drill": an existing store needs an ALTER for a column SCHEMA brings back.

## Tests

- `test/restore.test.ts`: a store made without the column refuses the restore, gets it from `migrateCanaryId`
  (twice, as a restart would), then restores row for row.

## After release

- `handoff/own-restore-drills-followup.md`: Home's next retry, a day after the last failure, should pass.

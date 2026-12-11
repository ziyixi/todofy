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
- `packages/backup-kit` drill: an app that passes its release (`BUILD_SHA`) to `drillTick` and `drillDue` tries a
  failed drill again at once under a new release, not a day later, so a fix is proved when it ships. Home passes it;
  the other apps keep the day's retry until they do.
- `dashboard/docs/backup.md` "Restore drill": an existing store needs an ALTER for a column SCHEMA brings back, and the
  retry under a new release.

## Tests

- `test/restore.test.ts`: a store made without the column refuses the restore, gets it from `migrateCanaryId`
  (twice, as a restart would), then restores row for row.
- `packages/backup-kit/test/drill.test.ts`: a failed drill is due at once under another release (also for a record kept
  before releases were), a day later under the same one, and a passed drill waits its 30 days whatever the release.

## After release

- `handoff/own-restore-drills-followup.md`: Home's drill runs again at the release's first tick and should pass.

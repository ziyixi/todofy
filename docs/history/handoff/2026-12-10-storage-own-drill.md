# Storage's own restore drill: its own restore code, not the generic load

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- `storage/worker/src/restore.ts`: Storage's own monthly drill on the apps' shared drill (`@ziyixi/backup-kit`
  `drill.ts`) and Storage's real restore: the scratch StorageState `restore-drill-own` restores the newest complete
  backup into its real tables, verifies every table and empties itself; the routed object keeps the record under the KV
  key `own_restore_drill`. Due once Storage made its first backup, with `RESTORE_DRILLS = "on"`.
- `state.ts`: Alarm job `own_drill` (`schedule.ts`), the scratch's `drillStart`/`drillState` (only in that object), its
  Alarm runs only the restore's steps; the status hands the record to Ops.
- `drill.ts`: the generic drill no longer loads Storage's own backup (its bucket source is gone); `drillOps` counts the
  own drill as the app `storage`, so `drill_storage_age_hours`, `restore_drill_passed_apps`/`_failed_apps` and the two
  warnings keep their meaning (Home's capability check reads the same counter).
- Tests: `drillOps` with the own record, the scheduler with the new job, a workerd test that restores a backup into
  Storage, lets it back itself up and polls the scratch until the drill is done with every table verified.
- Docs: `storage/docs/restore-drill.md` "Storage's own backup".

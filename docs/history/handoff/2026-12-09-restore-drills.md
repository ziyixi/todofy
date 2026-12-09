# Storage drills the backups it holds every month

Branch: claude/project-thread-z7oria
Status: merged
Archived: 2026-12-09

## Done

- `storage/worker/src/drill.ts`: one more Alarm job. Once a month per app it restores the newest backup of every
  second copy in `BACKUP_OBJECT_CALLERS` (but the private application's, which drills its own repository) and of
  Storage itself into an empty scratch StorageState (`restore-drill`), streaming each part (size, SHA-256, rows) and
  then checking each table's row count and SQLite's `quick_check`. Nothing is changed; the drill only reads.
- Ops: `restore_drill_failed` (a finding) and `restore_drill_stale` (no pass for 35 days), both warnings, plus
  `restore_drill_passed_apps`, `restore_drill_failed_apps` and `drill_<app>_age_hours`. `storage/app.toml` lists both
  codes. `RESTORE_DRILLS = "on"` in `storage/wrangler.toml` turns it on; the runtime harness leaves it off but in its
  own drill suite.
- StorageState's constructor moves an Alarm set later than a job already due, so the first drills start with the
  release rather than at the next daily backup.
- Docs: `storage/docs/restore-drill.md`, the Ops table in `storage/README.md`, `storage/docs/backup.md`.

## Post-release checks

- After main's Storage release, Home's Storage tile shows the drill counters: `restore_drill_passed_apps` equals the
  drilled apps (seven copies and Storage), with no `restore_drill_*` signal. A `no_backup` for an app means its copy
  never completed: fix that app's second copy.

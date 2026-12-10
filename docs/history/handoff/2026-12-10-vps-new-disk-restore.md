# A new VPS restores Newsletter's database from its off-site backup

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Why

- Moving to a new server must restore from code. Newsletter's database (runs, editions, feedback, delivery ledger)
  had a daily off-site backup, but bringing it back meant downloading the Dropbox copy, rebuilding offline, copying it
  onto the server and replacing the file with the service stopped.

## Done

- Storage: the VPS backup key may also read its own namespace `vps-copies` (still no replacing PUT, nothing deletes).
- `personal-cloud restore` (`platform/src/personal_cloud/backup/recovery.py`): for each database in
  `RESTORE_DATABASES` whose file is absent, the newest complete backup is listed, downloaded (each part checked),
  rebuilt next to its place by `restore.py` (now able to restore only named databases) and moved in. Outcomes
  `current`, `nothing_recorded`, `restored`; a WAL or journal without its database is `workspace_diverged`.
- The installer runs it once, before any workload starts, as the Job `platform-restore` made from the rendered
  `platform-backup` CronJob's pod, for Newsletter only (the release ledger belongs to the host it ran on), and stops
  with `STATE_RESTORE_FAILED` on any failure. New event `state_restore` with the outcome.
- Docs: Storage VPS backup, installer README, platform README, rebuild data-recovery table.

## Next

- The clean-VPS drill (rebuild work) runs the installer on a GitHub Actions runner with a synthetic backup, so this
  path is exercised continuously.

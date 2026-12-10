# The VPS backup job logs through the shared job kit

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `platform/src/personal_cloud/backup/job.py` runs under `jobkit.run(..., job="platform-backup")`: a `started` line,
  then `done` with the same counts as before (databases, tables, rows, parts, objects, bytes) or `failed` with a
  declared code, each with `duration_ms`. The job's own `vps_backup` line and its two exception handlers are gone;
  SIGTERM at `activeDeadlineSeconds` is now the code `deadline` instead of an unlogged kill.
- The clean-host drill (`tools/vps-bootstrap/drill/clean_host.py`) reads the `done`/`failed` line of `platform-backup`;
  it was the only reader of the old line.
- `storage/docs/vps-backup.md` describes the new lines; the job's tests check the `started` line and the last line.

## Unchanged

- The CronJob, its inputs, the objects it writes and Storage's side. `personal-cloud restore` (`recovery.py`) keeps its
  `vps_restore` line: the installer (`tools/vps-bootstrap/cluster.py`) reads it from a bundle that may predate the image.

## After merge

- The platform image re-releases (job.py is in it). The next `platform-backup` run logs `started` and `done`; Storage's
  `vps_backup_age_hours` on Home's Storage page (原始计数) shows the backup arrived.

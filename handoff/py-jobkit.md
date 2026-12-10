# Shared standard-library kit for the VPS batch jobs

Branch: claude/project-thread-b2kqyz
Status: in-progress
Updated: 2026-12-10

## Done

- `packages/py-jobkit/src/jobkit.py`: one standard-library module (Python 3.10 syntax) with the fixed failure-code
  table (`FAILURE_CODES`, `declare_codes`, `JobError` refusing undeclared codes), `emit` and `run` (`started`, then
  `done` or `failed` with the job's name and `duration_ms`; SIGTERM → `deadline`, unexpected → `internal`, exit 1),
  `secret` (variable or `<NAME>_FILE`), `request` (User-Agent `personal-cloud-job/1`, a timeout per attempt, bounded
  body, bounded retries of 0/429/5xx with Retry-After or 4, 8, 16 s, no redirects followed) and `StorageObjects` (create-only batches, list
  pages, bounded reads, counters). Own tests (`//packages/py-jobkit:check`), including a loopback HTTP server and a
  check that it imports only the standard library and parses as Python 3.10.
- Platform backup moved onto it: `BackupError` is `JobError` and the backup's 20 codes are declared in `export.py`;
  `UploadStore` is a `StorageObjects` that sends each manifest alone (its own transport, hash and constants are gone);
  `personal-cloud restore` (`recovery.py`) reads through `StorageObjects` (its own reader is gone). The platform
  image carries `jobkit.py` beside `personal_cloud` (`//platform:image_jobkit_files`).
- The clean-host drill (`tools/vps-bootstrap/drill`) imports `StorageObjects` in place of the removed reader.
- `storage/docs/vps-backup.md`: the manual offline restore command puts jobkit on `PYTHONPATH`.
- Unchanged on purpose: `job.py`'s final `vps_backup` line (the drill's `clean_host.py` reads it) and the CronJob.
- Not moved: Mail Hero's owner-run download tool (`mail-hero/deploy/backup`) keeps its own client; it streams
  objects up to 64 MiB to disk and runs standalone from its directory on the owner's machine.

## Evidence

- `bazel test //packages/py-jobkit:check //platform/tests/backup/... //tools/vps-bootstrap/drill/...
  //platform/checks/...`: pass.
- `//platform:image_source_layer` lists `opt/personal-cloud/app/jobkit.py` next to `personal_cloud/`.
- Release: the platform image (its source layer changes); no Worker.

## After merge

- The platform-backup CronJob's next run writes the same events and objects as before (`vps_backup` line, batches,
  manifest alone). Home's `vps_backup_age_hours` keeps moving.

## Next

- Platform onboarding step 6 builds the shared k3s backup job on `run`, `secret` and `StorageObjects`.
- The private application's backup moves onto jobkit in the private repo.
- C6's second half: the VPS services' Access assertion check (py-access).

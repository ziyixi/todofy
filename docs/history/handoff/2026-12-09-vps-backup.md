# The VPS's SQLite state gets a daily off-site backup

Branch: claude/project-thread-z7oria
Status: merged
Archived: 2026-12-09

## Done

- `platform/src/personal_cloud/backup/`: `personal-cloud backup` snapshots each database with SQLite's online backup
  API, exports every table in the shared backup format (`vps-backup-v1`: gzip JSON-array rows with rowids, the schema,
  sequences and `user_version` in the manifest), and uploads to Storage's `POST /api/storage/v1/content` in create-only
  batches, the manifest last and alone, retrying retryable answers a bounded number of times. `restore.py` rebuilds
  the databases offline and checks sizes, SHA-256, row counts and `integrity_check`.
- `platform/k3s/newsletter/backup.yaml`: the CronJob `platform-backup` (11:20 UTC, platform image) mounts the
  Newsletter data and release state volumes and a scratch `emptyDir`; it reads the Fleet report key from the observer's
  secret. The release renders it like the observer CronJob: `resources.py`, `reconcile.py`, the runtime proto's
  resource key (`platform-backup`) and the plan's fourteen changes, with two exact entries in `proto/reviewed-rules.json`
  (Fleet deploys before the VPS in CI).
- Storage: `worker/src/vps-backup.ts`. The Worker secret `VPS_BACKUP_KEY` is a fixed client of `vps-copies` that may
  only batch-create, stat and list. A committed manifest records the time; Ops reports `vps_backup_age_hours` and
  `vps_backup_stale` (36 hours), and the monthly drill restores the newest backup as the app `vps` once one exists.
- The deploy derives `VPS_BACKUP_KEY` (HKDF-SHA256 of `FLEET_REPORT_HMAC_KEY`) with a new `derived` row of the shared
  deploy wrapper (`tools/cloud-config/worker-deploy.mjs`); the release action passes the existing GitHub secret.
- Docs: `storage/docs/vps-backup.md`, Storage README, restore-drill, second copies, rebuild, platform README.

## After release

- Storage's status carries no `vps_backup_stale` before 36 hours; after the first 11:20 UTC run,
  `vps_backup_age_hours` is small and `/namespaces/vps-copies/backups/<time>/manifest.json` exists.
- The next restore drill after the first backup lists `drill_vps_age_hours`.

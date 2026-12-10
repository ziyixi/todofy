# A second copy of the VPS's backups

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- Storage (`worker/src/vps-copy.ts`, storage/docs/vps-backup.md "The second copy"): when the VPS backup key's batch
  commits a backup's manifest, StorageState's Alarm job `copy` copies the newest complete backup of `vps-copies`
  (Dropbox) into its own R2 bucket `storage-backups` under `vps-copies/`, parts streamed with their size and SHA-256
  checked (R2 checks the SHA-256 too), manifest last; it keeps the newest 7 complete copies. Failed steps retry from the
  same part (1 minute, doubling to 6 hours); without a commit it looks again daily. Nothing in Dropbox changes.
- Ops: `vps_copy_age_hours` and `vps_copy_stale` (warning, metric `has_copy`; a newer backup waited 3 days). Home labels
  it; storage/app.toml lists it.
- Catalog: `[platform.second_copy] by = "storage"` (Storage copies the VPS backup job's backups; evidence: the app's
  backup is a `job` and Storage reports `vps_copy_stale`). Newsletter and platform declare it; the gaps handoff is
  archived (2026-12-10-platform-capability-gaps.md). The coverage table and rebuild plan are regenerated.
- Storage's Worker bundle budget → 146 KiB gzip (140.2 KiB measured with the copy before the pull-back merged, about 142 KiB with both).

## After merge

- Storage's release starts the first copy at once (a committed VPS backup exists): `vps_copy_age_hours` appears on
  Storage's status within minutes; `vps-copies/backups/<time>/manifest.json` exists in `storage-backups`.
- After the next 11:20 UTC backup, the counter returns to 0.

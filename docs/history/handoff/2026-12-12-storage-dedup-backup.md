# Storage deduplicated KV archive backend and cloud-side rolling retention

Branch: storage-kv-dedup-backup
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

Added content-addressed deduplicated second-copy archival (`kv-copies`) and cloud-side rolling retention to `storage`
so the upcoming VPS key-value store can back up hourly deltas and daily base snapshots with a strictly create-only
derived credential (`KV_BACKUP_KEY`) while keeping 7+ copies at ~1x bytes in both Dropbox and R2.

## Completed

- `storage/deploy/deploy-vars.mjs`, `storage/worker/src/{env.ts, machine-gate.ts}`: derived `KV_BACKUP_KEY` and
  `KV_BACKUP_KEY_PREVIOUS` via HKDF-SHA256 (`todofy storage kv-backup v1`) and admitted them in the edge machine gate.
- `storage/worker/src/kv-backup.ts`: fixed create-only client for `kv-copies` (no PUT/delete), `kv-backup-v1` base and
  delta manifest validator, and `kv_backup_stale` / `kv_backup_age_hours` Ops facts.
- `storage/worker/src/kv-copy.ts`, `drill.ts`, `schedule.ts`, `ops-status.ts`, `state.ts`: deduplicated R2 second copy
  (`bucket.head()` skips existing `objects/<sha256>`), R2 retention (`kvCopyRetention`, keeping newest 7 bases +
  drill-proven pinned base + active deltas + union of referenced objects), cloud-side Dropbox rolling cleanup via
  `cleanup.ts` 14-day `.storage-trash/` grace period (`startKvDropboxCleanup`), monthly restore drill integration
  (`kv-backup-v1` CHECK_ONLY SHA-256 verification), and `kv_copy_stale` / `kv_copy_age_hours` Ops signals.
- `contracts/backup-retention-v1/implementations.json`, `storage/worker/test/retention-contract.test.ts`: registered
  `storage-kv-copy` and proved `kvCopyRetention` against all 432 Lean-exported contract cases.
- `storage/app.toml`, `dashboard/web/src/lib/labels.ts`, regenerated service catalog and cloud-config artifacts.
- `storage/worker/test/{kv-backup.test.ts, kv-copy.test.ts, runtime/kv-backup.test.ts, ops.test.ts}` and
  `storage/README.md`.

## Verification

- `bazel test //storage:check //contracts/backup-retention-v1:check //.github/scripts:backup_cleanups_test //tools/service-catalog:completeness_test //dashboard:check //handoff:check //.github/scripts:docs_test`
- `handoff_privacy_cli --public-root /home/antigravity/ziyixi/todofy`: 0 findings.

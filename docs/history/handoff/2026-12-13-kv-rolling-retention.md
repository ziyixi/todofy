# Decouple KV rolling retention and inline small archived payloads

Branch: kv-rolling-retention
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Added `"kv-copies"` to `BACKUP_ROLLING_RETENTION` in `storage/wrangler.toml` and `storage/worker/src/backup-callers.ts`, returned any drill-proven base manifest key via `x-storage-proven-backup` on `KV_CLIENT_ID` list responses, enforced `proven_root_missing` in `storage/worker/src/cleanup.ts`, and removed format-coupled Dropbox cleanup scanning from `storage/worker/src/kv-copy.ts` (preserving deduplicated R2 second copies).
- Extended `packages/py-jobkit` `StorageObjects` with `list_objects` metadata and `proven_backup` tracking, and taught `kv-store/src/kv_store/sync.py` to publish bounded `.storage-cleanup/kv-rolling-<stamp>.json` manifests inside `.sync.lock` (eliminating concurrent upload races and multi-batch >1,000-entry backlogs) while registered under `contracts/backup-retention-v1/implementations.json` (`kv-store-dropbox`).
- Fixed `storage/worker/src/drill.ts` (`newestKvBase`) to list file entries rather than folder entries under `manifests/` so monthly restore drills discover `kv-backup-v1` base manifests.

## After release

- Confirm `CI and deploy` publishes `storage` and `kv-store`, and verify `Private lane` plus same-SHA `Personal cloud reconcile` green on `main`.

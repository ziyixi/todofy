# Recover the storage service from an independent copy

Branch: codex/h38-storage-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: storage, rebuild, backup

## Changes

- Adds independent second-copy export and automatic empty-account restore for `StorageState` metadata (namespaces, quota, trash, cleanup batches, usage counters, historical client IDs) while keeping all authentication material (Dropbox tokens, signing keys, active API keys) out of the backup copy.
- Updates `contracts/ops-v1/README.md`, `contracts/backup-retention-v1/implementations.json`, service catalog completeness, and `storage/app.toml` / `wrangler.toml`.
- Adds `tools/rebuild-drill/apps/storage.ts` exercising two synthetic accounts, revoked keys, namespace tiers, cleanup trash, object scan, and re-issued permissions, and excludes Storage's scratch `drill_t<n>` tables from the rebuild-drill snapshot comparison (`tools/rebuild-drill/src/state.ts`).

## Verification

- Local Bazel uncached (`--jobs=2 --local_test_jobs=1 --nocache_test_results`): `//:format -- --check` plus 25/25 targets passed (`//storage:check`, `//tools/rebuild-drill:check`, `//handoff:check`, `//.github/scripts:docs_test`, `//contracts/backup-retention-v1:gate_test`, `//tools/service-catalog/tests:test_completeness`).
- `private/ops/check_inventory.py`: `OPS_INVENTORY_OK`.

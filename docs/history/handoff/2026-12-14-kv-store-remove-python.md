# Remove legacy Python kv-store implementation

Branch: wave2b-kv-store-cleanup
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done
- Removed the legacy Python `kv-store` implementation (`kv-store/src/`, `kv-store/checks/`, `kv-store/tests/`, `kv-store/pyproject.toml`) and dropped `"kv-store"` from the root Python `pyproject.toml` workspace members now that `kv-store` runs as a pure Go static distroless service (`8a42297fa` deployed and reconciled on `main`).
- Added the pure-Go binary black-box CLI/HTTP integration test (`kv-store/go/cmd/kv-store/blackbox_test.go`) into `//kv-store:check`.
- Updated `contracts/backup-retention-v1/implementations.json` (`kv-store-dropbox` -> `kv-store/go/sync/retention.go:PlanKvRetention` and `kv-store/go/sync/retention_contract_test.go`), extended `.github/scripts/test_backup_cleanups.py` to recognize Go `func` definitions, narrowed `contracts/backup-retention-v1/BUILD.bazel` visibility, and updated `docs/backup-second-copies.md`.

## Remaining
- Wait for branch `CI gate` on this archive commit and squash-merge to `main`.

## Merge order
1. Confirmed Wave 2B PR 1 (`8a42297fa`) deployed (`KV store deploy`) and reconciled (`Personal cloud reconcile`) on `main`.
2. Verified full branch `CI gate` green on this cleanup PR, archived this handoff, and squash-merged to `main`.

## Evidence
- Local `//kv-store:check`, `//contracts/backup-retention-v1:check`, `docs_test`, `test_backup_cleanups.py`, and branch `CI and deploy` (`CI gate` = `success`) all passed.

## After release
- Confirm same-SHA `CI and deploy` and `Personal cloud reconcile` succeed on `main`.

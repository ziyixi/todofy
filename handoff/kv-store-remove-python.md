# Remove legacy Python kv-store implementation

Branch: wave2b-kv-store-cleanup
Status: in-progress
Updated: 2026-12-14

## Done
- Removed the legacy Python `kv-store` implementation (`kv-store/src/`, `kv-store/checks/`, `kv-store/tests/`, `kv-store/pyproject.toml`) and dropped `"kv-store"` from the root Python `pyproject.toml` workspace members now that `kv-store` runs as a pure Go static distroless service.
- Added the pure-Go binary black-box CLI/HTTP integration test (`kv-store/go/cmd/kv-store/blackbox_test.go`) into `//kv-store:check`.
- Updated `contracts/backup-retention-v1/implementations.json` (`kv-store-dropbox` -> `kv-store/go/sync/retention.go:PlanKvRetention` and `kv-store/go/sync/retention_contract_test.go`), extended `.github/scripts/test_backup_cleanups.py` to recognize Go `func` definitions, narrowed `contracts/backup-retention-v1/BUILD.bazel` visibility, and updated `docs/backup-second-copies.md`.

## Remaining
- Wait for Wave 2B PR 1 (`8a42297fa`) `KV store deploy` and same-SHA `Personal cloud reconcile` to converge on `main`, then push this PR, verify branch `CI gate`, archive this handoff, and squash-merge.

## Merge order
1. Confirm Wave 2B PR 1 (`8a42297fa`) is deployed and reconciled on `main`.
2. Push this branch, pass branch `CI gate`, archive handoff, and squash-merge.

## Evidence
- Pending local verification (`//kv-store:check`, `//contracts/backup-retention-v1:check`, `//.github/scripts:*`) and branch `CI gate`.

## After release
- Confirm same-SHA `CI and deploy` and `Personal cloud reconcile` succeed on `main`.

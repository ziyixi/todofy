# Rewrite kv-store in pure Go and switch OCI image to static distroless

Branch: wave2b-kv-store-go
Status: in-progress
Updated: 2026-12-14

## Done
- Implemented the pure-Go `kv-store` service under `kv-store/go/` (`engine`, `auth`, `sync`, `server`, `cmd/kv-store`) using `modernc.org/sqlite` (`pure = "on"`), `proto/go/wirejson`, `proto/kvstore/v1:go`, `packages/go-access`, and `packages/go-jobkit`, preserving exact SQLite WAL + FTS5 + CAS blob schema, dual-ingress Access JWT pre-body verification, constant-time Bearer token isolation, HKDF-SHA256 derived namespace/backup keys, rolling `.storage-cleanup` manifests, and all CLI subcommands (`serve`, `flush-delta`, `snapshot-base`, `restore`, `identity`, `probe`).
- Added Go unit tests and Lean `contracts/backup-retention-v1` contract replay test (`//kv-store/go/sync:retention_contract_test`) plus language-agnostic black-box HTTP/CLI parity and cross-compatibility tests (`//kv-store/tests:test_kv_store_blackbox`) verifying Python <-> Go disk (`kv.db` + `blobs/`) and backup/restore interoperability in both directions.
- Switched `//kv-store:image` from `@python_base_linux_amd64` to `@distroless_static_linux_amd64` with the static `linux/amd64` Go binary, updated `tools/bazel/images/kv_store_identity.py` (`/opt/kv-store/build-info.json`), `tools/bazel/python/container_test.py` (`identity` + `probe`), `.github/actions/build-kv-store/action.yml`, and `kv-store/README.md`.

## Remaining
- Finish full local audit checks, push branch and open PR, verify branch `CI gate` (including Linux `//kv-store:container_test`), archive this handoff, and squash-merge.
- After `main` convergence (`KV store image` + `KV store deploy` + same-SHA `Personal cloud reconcile`), delete the Python `kv-store` implementation and update `contracts/backup-retention-v1/implementations.json` in the follow-up cleanup PR.

## Merge order
1. Merge this PR (Go `kv-store` + black-box parity suite + static distroless OCI image switch) and confirm same-SHA `KV store deploy` and `Personal cloud reconcile` succeed on `main`.
2. Open and merge the follow-up PR removing Python `kv-store/src/kv_store/` and migrating the `kv-store-dropbox` retention registry pointer to Go.

## Evidence
- `bazel test //kv-store:check` (all Go, Python, Lean retention contract, Ruff, and black-box cross-compatibility tests) and `linux/amd64` distroless OCI archive build verified locally.

## After release
- Confirm same-SHA `CI and deploy` (`KV store image`, `KV store deploy`) and `Personal cloud reconcile` succeed on `main`, and observe clean `kv-store-flush` / `kv-store-backup` execution before opening the Python removal PR.

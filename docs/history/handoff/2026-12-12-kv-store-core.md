# Shared VPS KV store core and transport contract

Branch: kv-store-core
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Added `proto/kvstore/v1/kvstore.proto` (wire JSON profile for `BatchGet`, `BatchPut`, `BatchDelete`, `Scan`, `StatBlobs`, `SearchText`) wired into both TypeScript (`//proto/ts:kvstore_v1_ts`) and Python (`//proto/python/src/ziyixi_proto:kvstore_v1_py`).
- Extended the read-only query and review proto enums (`proto/graph/query/v1/`, `proto/graph/review/v1/`) and synced `personal-mcp/worker/src/graph.ts` with the new additive values.
- Implemented `kv-store/` (`src/kv_store/{engine,auth,sync,server,__main__}.py`):
  - Single-writer SQLite WAL `WITHOUT ROWID` engine with `<= 64 KiB` inline / `> 64 KiB` CAS blob spill, upload-safe LRU eviction, transparent lazy remote fetch with SHA-256 verification, per-namespace byte quotas, and literal-quoted `FTS5` search.
  - Dual-ingress FastAPI server: public `:8080` verifies Cloudflare Access service-token JWT (`packages/py-access`) before reading request bodies plus constant-time SHA-256 `Bearer kv_<token>` namespace isolation; internal `:8081` enforces `Bearer kv_<token>` namespace isolation.
  - Create-only deduplicated backups (`kv-backup-v1`) via `packages/py-jobkit` `StorageObjects` and HKDF-SHA256 key derivation (`todofy storage kv-backup v1`), zero-request clean skip for hourly deltas, and empty-disk restore with `PRAGMA integrity_check` and FTS5 rebuild.
  - Hermetic `linux_amd64` OCI image (`//kv-store:kv-store`) and offline `--network none` `//kv-store:container_test`.

## Verification

- `bazel test //kv-store:check //proto:check //personal-mcp:check //.github/scripts:audit_test //.github/scripts:docs_test //handoff:check`
- Privacy scan over public repository (`0 findings`).

## Follow-ups

- Wire `kv-store` k3s Deployment, Cloudflare Tunnel/Access ingress (`^/api/kv/v1/`), service catalog, and rebuild parity in the next PR.

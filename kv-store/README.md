# KV Store (`kv-store`)

Shared VPS key-value, content-addressed blob, and full-text search service backed by SQLite (WAL) with create-only
deduplicated backups through `Storage` (`kv-copies` namespace).

## Design

- **Single SQLite WAL engine (`src/kv_store/engine.py`)**:
  - `kv_entries` (`WITHOUT ROWID`, keyed by `(namespace, key)`) stores values up to 64 KiB inline; larger payloads
    transparently spill to content-addressed files under `<data-dir>/blobs/<sha256[:2]>/<sha256>` with SHA-256
    verification and bounded local LRU eviction (never evicting blobs not yet confirmed uploaded to `Storage`).
  - Evicted blobs are transparently lazy-fetched from `Storage` (`objects/<sha256>`) with SHA-256 integrity checks.
  - Per-namespace `FTS5` virtual table (`kv_fts`) provides full-text search with strict server-side literal quoting to
    prevent FTS5 operator injection.
  - Per-namespace byte quotas and monotonic `dirty_seq` tracking.
- **Dual ingress authentication (`src/kv_store/auth.py`)**:
  - Public listener (`:8080`, bound to `127.0.0.1:18768` behind the platform Cloudflare Tunnel): verifies the Cloudflare
    Access service-token JWT (`packages/py-access`) **before** reading the request body, then verifies a constant-time
    SHA-256 `Bearer kv_<token>` credential mapped strictly to one server-owned `namespace`.
  - Internal listener (`:8081`, k3s `ClusterIP` only): verifies `Bearer kv_<token>` -> single `namespace` isolation for
    low-latency in-cluster jobs.
  - By default, per-namespace Bearer tokens for declared `KV_DERIVED_NAMESPACES` are derived deterministically via
    RFC 5869 HKDF-SHA256 from `FLEET_REPORT_HMAC_KEY` (`info = "todofy kv-store bearer v1:<namespace>"`), requiring no
    manual per-host Secret; downstream callers receive only their own single-namespace derived token, never the root key.
    An explicit `KV_TOKEN_POLICY_FILE` or `KV_TOKEN_POLICY_JSON` overrides derived grants when present.
- **Create-only deduplicated backups (`src/kv_store/sync.py`)**:
  - Derives its `Storage` application key via HKDF-SHA256 from `FLEET_REPORT_HMAC_KEY` (`info = "todofy storage kv-backup v1"`)
    and uploads via `packages/py-jobkit` `StorageObjects` with zero delete rights.
  - Hourly `flush-delta` sends zero HTTP requests when `dirty_seq == flushed_seq`; otherwise uploads only newly
    referenced blobs + a gzipped delta log + `manifests/<YYYY-MM-DDTHHMMSSZ>-delta.json`.
  - Daily `snapshot-base` creates a WAL-consistent SQLite backup, deduplicates against already-uploaded blobs, and
    commits `manifests/<YYYY-MM-DDTHHMMSSZ>-base.json`. Rolling retention and garbage collection run exclusively in
    Cloudflare `StorageState`'s Alarm (`kv-copy.ts`) with a 14-day `.storage-trash/` grace period.
  - Empty-disk `restore` replays the latest base snapshot plus subsequent deltas, checks `PRAGMA integrity_check`, and
    rebuilds `kv_fts`.

## Verification

```bash
bazel test //kv-store:check
```

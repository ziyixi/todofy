# KV Store (`kv-store`)

Shared VPS key-value, content-addressed blob, and full-text search service backed by SQLite (WAL) with create-only
deduplicated backups through `Storage` (`kv-copies` namespace).

## Design

- **Single SQLite WAL engine (`go/engine/`, pure-Go `modernc.org/sqlite`)**:
  - `kv_entries` (`WITHOUT ROWID`, keyed by `(namespace, key)`) stores values up to 64 KiB inline; larger payloads
    transparently spill to content-addressed files under `<data-dir>/blobs/<sha256[:2]>/<sha256>` with SHA-256
    verification when they are stored and whenever they are read (a file that a power cut damaged counts as missing: it
    is fetched or put again, never served or backed up), per-namespace blob ownership (`kv_namespace_blobs`), and bounded
    local LRU eviction (never evicting blobs not yet confirmed uploaded to `Storage`). Unreferenced staging blobs count
    toward namespace quota and expire after 24 hours.
  - Evicted blobs are transparently lazy-fetched from `Storage` (`objects/<sha256>`) while the request that asked for them
    waits, with SHA-256 integrity checks. A blob that Storage does not have either, or only damaged, answers 404; a
    Storage that refuses or is down answers 500 or 503.
  - One `FTS5` virtual table (`kv_fts`), searched only within the caller's namespace, provides full-text search with
    strict server-side literal quoting to prevent FTS5 operator injection.
  - Per-namespace byte quotas and monotonic `dirty_seq` tracking.
- **Dual ingress authentication (`go/auth/`, `go/server/`)**:
  - Public listener (`:8080`, reached via `Service/kv-store:8080` behind the data-plane K3s Cloudflare Tunnel): verifies the Cloudflare
    Access service-token JWT (`packages/go-access`) **before** reading the request body, then verifies a constant-time
    SHA-256 `Bearer kv_<token>` credential mapped strictly to one server-owned `namespace`.
  - Internal listener (`:8081`, k3s `ClusterIP` only): verifies `Bearer kv_<token>` -> single `namespace` isolation for
    low-latency in-cluster jobs.
  - By default, per-namespace Bearer tokens for declared `KV_DERIVED_NAMESPACES` are derived deterministically via
    RFC 5869 HKDF-SHA256 from `FLEET_REPORT_HMAC_KEY` (`info = "todofy kv-store bearer v1:<namespace>"`), requiring no
    manual per-host Secret (and accepting optional `FLEET_REPORT_HMAC_KEY_PREVIOUS` during key rotation); downstream
    callers receive only their own single-namespace derived token, never the root key.
    An explicit `KV_TOKEN_POLICY_FILE` or `KV_TOKEN_POLICY_JSON` overrides derived grants when present.
- **Create-only deduplicated backups (`go/sync/`)**:
  - Derives its `Storage` application key via HKDF-SHA256 from `FLEET_REPORT_HMAC_KEY` (`info = "todofy storage kv-backup v1"`)
    and uploads via `packages/go-jobkit` `StorageObjects` with zero delete rights.
  - Both copies are [jobs](../docs/jobs.md) (`kv-store job <id>`), which never run at the same time: looked at more often
    than they are due, resumed where they were cut off, with their record and unfinished work in `<data-dir>/jobs`,
    which no backup needs. `--now` runs one once more.
  - The hourly `kv-store-flush` sends zero HTTP requests when `dirty_seq == flushed_seq`; otherwise streams bounded changelog
    pages (`<= 5,000` rows / `<= 16 MiB` raw per compressed chunk) + newly referenced blobs + `manifests/<YYYY-MM-DDTHHMMSSZ>-delta.json`,
    advancing `flushed_seq` only if `last_base_manifest` did not change. A store without a base gets one.
  - The daily `kv-store-backup` creates a WAL-consistent SQLite backup, slices it into `16 MiB` page-aligned gzip chunks (well below `Storage`'s
    `32 MiB` object ceiling), sends those that Storage does not have from an earlier day, commits
    `manifests/<YYYY-MM-DDTHHMMSSZ>-base.json`, and, while no other copy can run, publishes
    `.storage-cleanup/kv-rolling-<stamp>.json` keeping the newest 7 complete base manifests, any drill-proven base
    returned in `x-storage-proven-backup`, their deltas, and all referenced `objects/<sha256>`
    (`BACKUP_ROLLING_RETENTION`). An incomplete manifest leaves only once its key's time is 2 days old, and an
    unreferenced object only once every run for 2 days found it unreferenced (first-seen times in
    `<data-dir>/.cleanup-unreferenced.json`, since a listing carries none). A manifest that could not be read is not
    incomplete: that run retires nothing (`cleanup_skipped` in its result) and the next daily one plans again.
  - `restore` runs before every start (`before` in [app.toml](app.toml)) and does nothing where `kv.db` exists. On an
    empty disk it streams and verifies the latest base chunks plus subsequent deltas (one it cannot read or parse fails
    it, so a restored store never misses writes silently), checks `PRAGMA integrity_check`, and rebuilds `kv_fts` in
    `<data-dir>/.tmp-restore`; the finished file becomes `kv.db` as the last step, so an interrupted restore starts over
    instead of being served without its deltas. The changelog numbers new writes after the restored ones, and a value
    stays visible only in the namespaces whose rows name it. A caller uploads unused staged values again. Until
    `kv.db` exists, `job` refuses to create an empty one. If Storage is waiting for Dropbox, Kubernetes retries the
    init container. The [rebuild drill](../tools/rebuild-drill/README.md) exercises both the missing connection and
    recovery of large values on demand.

- **Request tracing ([go-tracing](../packages/go-tracing/README.md))**: requests, calls to `Storage` and backup runs are
  sent to `TRACES_ORIGIN` as names, times and statuses, never a key or a namespace; the trace store being away changes
  nothing (`faults/tracing/`). Its token is derived from `FLEET_REPORT_HMAC_KEY` too.

- **Static Distroless container image (`go/cmd/kv-store/`, `BUILD.bazel`)**:
  - Built as a pure static `linux/amd64` Go binary on `gcr.io/distroless/static-debian12` (`user = 10001:10001`,
    read-only root filesystem, `/opt/kv-store/build-info.json` identity baked in, verified by `kv-store identity` and
    offline `kv-store probe` in `container_test`).
  - Deploy hands each release to Flux, which applies [platform/k3s/kv-store](../platform/k3s/kv-store/kustomization.yaml)
    ([flux-release](../tools/flux-release/README.md)); `[deployment]` in [app.toml](app.toml) is its source
    ([guide](../docs/service-kit.md#releasing-to-the-vps)).

## Verification

```bash
bazel test //kv-store:check
```

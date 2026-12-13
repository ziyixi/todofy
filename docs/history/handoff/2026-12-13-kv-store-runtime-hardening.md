# Harden kv-store read-only rootfs, chunked streaming sync, and namespace blob isolation

Branch: kv-store-runtime-hardening
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Mounted bounded `/tmp` `emptyDir` (`64Mi`) with `TMPDIR=/tmp`, `SQLITE_TMPDIR=/tmp`, and optional `FLEET_REPORT_HMAC_KEY_PREVIOUS` across all four `kv-store` containers (`restore`, `kv-store`, `flush`, `backup`), baked `TMPDIR`/`SQLITE_TMPDIR` into `//kv-store` OCI image env, ran `//kv-store:container_test` under `--read-only` exercising `snapshot-base`, `flush-delta`, and `restore`, and added a manifest scratch-mount boundary test in `platform/tests/bootstrap/test_boundaries.py`.
- Implemented `16 MiB` SQLite page-aligned streaming base snapshot chunks, paged delta chunks (`<= 5,000` ops / `<= 16 MiB` raw), `fcntl.flock` serialization on `<data-dir>/.sync.lock`, atomic `last_base_manifest` CAS on `flushed_seq`, threadpool execution for synchronous HTTP/blob handlers, `_PREVIOUS` HKDF derived-token rotation, and `kv_namespace_blobs` per-namespace blob ownership, staging quota accounting, and 24-hour unreferenced orphan cleanup.
- Verified `bazel test //kv-store:check //platform:check //tools/vps-release:check //handoff:check //.github/scripts:docs_test` and `audit_test` Python/mypy/rules gates locally.

## After release

- Confirm `CI and deploy` publishes `kv-store` and `platform`, and verify same-SHA `Personal cloud reconcile` green on `main`.

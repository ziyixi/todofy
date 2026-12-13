# Zero-SSH KV store activation, dynamic PVC, and HKDF namespace tokens

Branch: zero-ssh-kv-store
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Added deterministic RFC 5869 HKDF-SHA256 per-namespace Bearer token derivation (`derive_namespace_token`, `TokenPolicy.from_derived_namespaces`) to `kv-store` from `FLEET_REPORT_HMAC_KEY` (`info = "todofy kv-store bearer v1:<namespace>"`), keeping `KV_TOKEN_POLICY_JSON` optional (`optional: true`) so both existing VPS activations and fresh 0->1 VPS rebuilds require zero manual per-host Secrets.
- Replaced the static `hostPath` `/srv/todofy/kv-store` PV in `platform/k3s/bootstrap/storage.yaml` and `tools/vps-bootstrap/host.py` with dynamic `storageClassName: local-path` provisioning on `PersistentVolumeClaim/kv-store-data`, mirrored by `platform/k3s/kv-store-storage/` for zero-SSH application on existing clusters.
- Wired the bounded, idempotent `k3s-enable-kv-store` operation and `kv-store` restartable workload into `.github/workflows/private-admin.yml`, passed optional `FLEET_REPORT_HMAC_KEY` cleanly for single-namespace token derivation when `KV_STORE_DEPLOY_ENABLED=true`, updated `docs/rebuild.md`, and pinned the private submodule to `148ade8`.

## Verification

- Local Bazel checks (`//kv-store:check`, `//platform/tests/bootstrap:all`, `//tools/vps-bootstrap/...`, `//.github/scripts:audit_test`, `//.github/scripts:docs_test`, `//handoff:check`) and privacy scan (`0 findings`).
- GitHub Actions `CI gate` passed before merge.

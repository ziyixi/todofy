# Activate KV store PVC and live VPS rollout

Branch: none
Status: follow-up
Updated: 2026-12-12

## Done

- Merged as `docs/history/handoff/2026-12-12-kv-store-platform-wiring.md` and `docs/history/handoff/2026-12-12-record-kv-store-access-identities.md`.
- Ran gated `Infra apply` on `main`, creating `cloudflare_zero_trust_access_{service_token,policy,application}.kv_store` and adding the `^/api/kv/v1/` -> `http://127.0.0.1:18768` tunnel ingress rule, verified zero drift in `Personal cloud reconcile`.
- Recorded the public `kv-store` Access audience (`[access_audiences]`) and `kv_store_client_digest` (`[access_client_digests]`) in `config/resources.toml` so the published `kv-store` OCI image bakes the live Access policy.

## Remaining

1. On the VPS host, create `/srv/todofy/kv-store` (`10001:10001`, mode `0700`), apply `platform/k3s/bootstrap/storage.yaml` for the `kv-store-data` PV/PVC, create the `kv-store-settings` Secret containing `KV_TOKEN_POLICY_JSON` (plus `KV_BACKUP_KEY` / Storage backup credentials as documented in `kv-store/README.md`), and register the `kv-store` workload entry in `platform-runtime-config` (`runtime.json`).
2. Set repository variable `KV_STORE_DEPLOY_ENABLED=true` and trigger a `kv-store` release on `main` so `kv-store-deploy` rolls out `Deployment/kv-store`, `CronJob/kv-store-flush`, and `CronJob/kv-store-backup`.
3. Confirm Fleet reports `kv-store` healthy, `kv-store-flush` and `kv-store-backup` succeed via Storage, and external Access-protected `/api/kv/v1/*` requests reject missing/invalid assertions before reading request bodies.

## After release

Archive this file once items 1 to 3 are observed and `Personal cloud reconcile` reports zero drift.

# Activate KV store via zero-SSH CI rollout

Branch: none
Status: follow-up
Updated: 2026-12-13

## Done

- Merged as `docs/history/handoff/2026-12-12-kv-store-platform-wiring.md`, `docs/history/handoff/2026-12-12-record-kv-store-access-identities.md`, and `docs/history/handoff/2026-12-13-zero-ssh-kv-store.md`.
- Ran gated `Infra apply` on `main`, recorded the public `kv-store` Access audience and client digest in `config/resources.toml`, switched `kv-store-data` to dynamic `local-path` provisioning, and enabled HKDF-derived per-namespace Bearer tokens from `FLEET_REPORT_HMAC_KEY` (no host directory creation or manual Secret needed).

## Remaining

1. Dispatch `Private administration` (`operation=k3s-enable-kv-store`) on `main` to apply `platform/k3s/kv-store-storage` and register `kv-store` in `platform-runtime-config`.
2. Ensure the GHCR package `todofy-kv-store` visibility is set to Public (one-time GitHub Packages setting matching the other VPS images in `docs/rebuild.md`).
3. Set repository variable `KV_STORE_DEPLOY_ENABLED=true` and run `CI and deploy` (`app=kv-store`) on `main`, then confirm Fleet health, `kv-store-flush`/`kv-store-backup`, and zero-drift `Personal cloud reconcile`.

## After release

Archive this file once items 1 to 3 are observed and `Personal cloud reconcile` reports zero drift.

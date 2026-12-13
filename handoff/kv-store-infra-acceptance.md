# KV store post-deploy natural-run acceptance

Branch: none
Status: follow-up
Updated: 2026-12-13
Area: kv-store, storage
Check: owner: verify natural kv-store-flush (:17 UTC) and kv-store-backup (11:35 UTC) green in Fleet and Storage

## Done

- Merged as `docs/history/handoff/2026-12-12-kv-store-platform-wiring.md`, `docs/history/handoff/2026-12-12-record-kv-store-access-identities.md`, `docs/history/handoff/2026-12-13-zero-ssh-kv-store.md`, and `docs/history/handoff/2026-12-13-update-private-pin-kv-store.md`.
- Ran gated `Infra apply` on `main`, recorded the public `kv-store` Access audience and client digest in `config/resources.toml`, switched `kv-store-data` to dynamic `local-path` provisioning, and enabled HKDF-derived per-namespace Bearer tokens from `FLEET_REPORT_HMAC_KEY`.
- Activated `kv-store` on the production cluster via zero-SSH `Private administration` (`operation=k3s-enable-kv-store`), enabled `KV_STORE_DEPLOY_ENABLED=true`, deployed `kv-store` via `CI and deploy` (`app=kv-store`, healthy rollout verified), synced downstream consumer credentials via `Private operations`, and confirmed zero-drift `Personal cloud reconcile` (`state: clean`).

## Remaining

1. Observe natural runs of `kv-store-flush` (hourly at `:17 UTC`) and `kv-store-backup` (daily at `11:35 UTC`), and confirm `kv-backup-v1` commits and Dropbox copy in Storage / Home / Fleet.

## After release

Archive this file once natural runs of `kv-store-flush` and `kv-store-backup` are observed green in Fleet and Storage.

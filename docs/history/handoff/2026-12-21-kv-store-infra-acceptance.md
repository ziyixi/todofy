# KV store post-deploy natural-run acceptance

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: kv-store, storage
Check: owner: on Home's Storage view, confirm kv_copy_age_hours is below 24 at any time after 2026-12-15 13:00 UTC

## Done

- Merged as `docs/history/handoff/2026-12-12-kv-store-platform-wiring.md`, `docs/history/handoff/2026-12-12-record-kv-store-access-identities.md`, `docs/history/handoff/2026-12-13-zero-ssh-kv-store.md`, and `docs/history/handoff/2026-12-13-update-private-pin-kv-store.md`.
- Ran gated `Infra apply` on `main`, recorded the public `kv-store` Access audience and client digest in `config/resources.toml`, switched `kv-store-data` to dynamic `local-path` provisioning, and enabled HKDF-derived per-namespace Bearer tokens from `FLEET_REPORT_HMAC_KEY`.
- Activated `kv-store` on the production cluster via zero-SSH `Private administration` (`operation=k3s-enable-kv-store`), enabled `KV_STORE_DEPLOY_ENABLED=true`, deployed `kv-store` via `CI and deploy` (`app=kv-store`, healthy rollout verified), synced downstream consumer credentials via `Private operations`, and confirmed zero-drift `Personal cloud reconcile` (`state: clean`).
- The Go rewrite (#660, then #661 removed the Python service) reached production in `CI and deploy` on 2026-12-14 (`KV store deploy` succeeded at 05:34 UTC), so `kv-store-backup` (daily at 11:35 UTC) first ran the Go image at 2026-12-14 11:35 UTC.
- Backup evidence for the Go image: the last backup before the switch was committed on 2026-12-13 around 11:35 UTC, so `kv_backup_stale` (36 hours without a committed `kv-backup-v1` manifest) would fire from about 2026-12-14 23:36 UTC unless a later manifest committed. Home's status at its 2026-12-15 00:00 UTC tick showed Storage `ok` with no signals and Fleet `ok` with no `workload_job_failed`, so at least one Go-era manifest committed and neither kv-store CronJob is failing.

## Remaining

1. The Dropbox copy of a Go-era backup is not proven yet: `kv_copy_stale` waits 3 days, so its absence says nothing about the first Go backup. Confirm `kv_copy_age_hours` on Home's Storage view is below 24 at any time after 2026-12-15 13:00 UTC: a copy made in the 24 hours before then started after the Go image was deployed, so it copied Go-era manifests.

## After release

Archive this file once item 1 is observed. If `kv_backup_stale` or `kv_copy_stale` fires meanwhile, treat it as a Go kv-store regression and fix it forward.

## Disposition

The outstanding checks moved to `handoff/storage-backup-live-checks.md`. Consolidation does not establish live acceptance.

# KV store platform, ingress, and CI wiring

Branch: kv-store-platform-wiring
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Registered `kv-store/app.toml` (`vps-service`, `via_fleet`, backup/second-copy/restore-drill via `storage`) and updated `contracts/backup-retention-v1/implementations.json` (`storage-kv-copy` -> `["kv-store"]`) plus regenerated service catalog regions (`BUILD.bazel`, `README.md`, `docs/service-catalog.md`, `docs/backup-second-copies.md`, `dashboard/`, `fleet/`, `tools/BUILD.bazel`).
- Added `platform/k3s/bootstrap/storage.yaml` (`personal-cloud-kv-store-data` PV `/srv/todofy/kv-store` and `kv-store-data` PVC) and `platform/k3s/newsletter/kv-store.yaml` (`Deployment/kv-store` with `restore` initContainer, `:8080` hostPort `18768` + `:8081` internal, `Service/kv-store`, `ConfigMap/kv-store-release`, `CronJob/kv-store-flush`, `CronJob/kv-store-backup`).
- Wired `kv-store` into `platform` (`status_daemon`, `deployment/resources.py`, `deployment/reconcile.py`, `deployment/controller.py`), `tools/vps-release/`, `tools/container-release/`, `tools/cloud-release/`, `tools/vps-bootstrap/`, and `tools/cloud-bootstrap/`.
- Added Cloudflare Access service token/policy/application (`kv_store`) and tunnel ingress rule (`^/api/kv/v1/` -> `http://127.0.0.1:18768`) in `infra/platform.tf`, `infra/outputs.tf`, `infra/scripts/`, `.github/scripts/infra_guard.py`, and `.github/workflows/infra-apply.yml`.
- Added `.github/actions/build-kv-store/action.yml`, extended `deploy-vps` / `package-vps` / `publish-image` actions, and wired `kv-store-image` (GHCR publish on `main`) + `kv-store-deploy` (gated on `vars.VPS_DEPLOY_ENABLED == 'true' && vars.KV_STORE_DEPLOY_ENABLED == 'true'`) in `.github/workflows/ci.yml`.

## Verification

- Local Bazel suites across `//kv-store:check`, `//platform:check`, `//infra:check`, `//tools/service-catalog:check`, `//tools/service-catalog:completeness_test`, `//contracts/backup-retention-v1:check`, `//tools/cloud-config:check`, `//tools/cloud-bootstrap:check`, `//tools/vps-bootstrap:check`, `//tools/vps-release:check`, `//tools/container-release:check`, `//tools/cloud-release:check`, `//tools/bazel/ci:check`, `//.github/scripts:check`, `//dashboard:check`, `//fleet:check`, and `//handoff:check`.
- Privacy scan over public repository (`0 findings`).

## Follow-ups

- Live one-time infrastructure activation and rollout tracked in `handoff/kv-store-infra-acceptance.md`.

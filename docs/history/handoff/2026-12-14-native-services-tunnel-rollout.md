# Native VPS deploy and zero-SSH OIDC secret sync for data-plane K3s tunnel

Branch: wave3b-native-services-tunnel-rollout
Status: merged
Archived: 2026-12-14

## Summary
- Moved `platform/k3s/services-tunnel/deployment.yaml` into `platform/k3s/newsletter/services-tunnel.yaml` and registered `Deployment/platform-services-tunnel` in `platform/k3s/newsletter/kustomization.yaml`, `platform/src/personal_cloud/deployment/resources.py`, and `platform/src/personal_cloud/deployment/reconcile.py` so `VPS deploy` and `Personal cloud reconcile` natively manage and roll out the 2-replica `RollingUpdate` (`maxUnavailable: 0`) tunnel deployment on every `main` merge.
- Added `services-tunnel-secret` job beside `observer-access` in `.github/workflows/ci.yml` invoking `private-release.yml` (`operation: k3s-sync-services-tunnel`, passing `CF_API_TOKEN` + cluster OIDC secrets only) before `vps-deploy`, and skipped heavy toolchain setup for `k3s-sync-services-tunnel` in `.github/workflows/private-release.yml`.
- Simplified `tools/vps-bootstrap` to use the unified `runtime.json` manifest (scaling `platform-services-tunnel` to `replicas: 0` when no `services_connector_token` is provided and in `Clean VPS drill`).
- Updated `platform`, `tools/vps-bootstrap`, and `.github/scripts/test_private_release_workflow.py` unit tests and `infra/README.md`.

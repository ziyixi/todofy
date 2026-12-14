# Data-plane K3s cloudflared tunnel (pre-apply infrastructure and manifest)

Branch: wave3b-data-plane-tunnel-preapply
Status: merged
Archived: 2026-12-14

## Summary
- Added `platform_services_host = "platform-services.ziyixi.science"` in `config/cloud.toml` and regenerated `infra/platform-identity.tf` and `infra/access.tf`.
- Declared the data-plane K3s tunnel (`platform_services`), its Cloudflare Tunnel ingress config (routing `/api/codex/v1/*`, `/api/kv/v1/*`, and `/api/newsletter/v1/*` directly to in-cluster ClusterIP Services with required Access audiences), its proxied CNAME DNS record, and its sensitive `platform_services_bootstrap` output in `infra/platform.tf`.
- Added dual `destinations` (legacy runtime host + data-plane host) on `codex_gateway`, `kv_store`, and `newsletter-console` Access applications while keeping existing Worker origins on the legacy runtime host until post-apply cutover.
- Added encrypted handoff export (`platform-services-bootstrap.hpke`) in `infra/scripts/platform_export.py` and `.github/workflows/infra-apply.yml`, updated `infra/scripts/infra_state.py`, `infra/scripts/bootstrap_state.py`, `.github/scripts/infra_guard.py`, and `infra/README.md`.
- Added port `8081` (`console`) to `platform/k3s/newsletter/service.yaml` and created `platform/k3s/services-tunnel/{kustomization.yaml,deployment.yaml}` (2-replica `RollingUpdate` `maxUnavailable: 0`, pinned `cloudflared` image digest matching `platform/versions.json`).
- Extended `tools/cloud-bootstrap` and `tools/vps-bootstrap` to validate optional `services_connector_token`, create `Secret/platform-services-tunnel`, and apply `services-tunnel.json` when supplied (preserving backwards compatibility with existing bundles).

## Follow-up
- See `handoff/data-plane-k3s-tunnel-apply.md` for the owner `Infra apply` dispatch, K3s secret/deployment rollout, and subsequent Worker origin cutover + hostPort retirement PRs.

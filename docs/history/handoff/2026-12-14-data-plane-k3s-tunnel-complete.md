# Data-plane K3s cloudflared tunnel cutover and cleanup

Branch: wave3b-cleanup-loopback-hostports
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Deployed `todofy-platform-services` Cloudflare Tunnel, proxied CNAME (`platform-services.ziyixi.science`), and cluster-DNS ingress rules (`codex-gateway:8080`, `kv-store:8080`, `newsletter:8081`).
- Applied least-privilege single-secret K3s RBAC (`Role/personal-cloud-actions-release` in `personal-cloud`) and deployed `Deployment/platform-services-tunnel` (`replicas: 2`, `RollingUpdate maxUnavailable: 0`) natively via `VPS deploy` with OIDC token sync (`services-tunnel-secret`).
- Switched `model-router` (`CODEX_EXECUTOR_ORIGIN`) and `newsletter-console` (`NEWSLETTER_ORIGIN`) to `platform_services_host`.
- Removed legacy loopback data-plane ingress rules (`/api/codex/v1/`, `/api/kv/v1/`, `/api/newsletter/v1/`) from the host tunnel, removed `platform_runtime_hostname` from data-plane Access destinations, and removed `hostPort` bindings (`18766`/`18767`/`18768`) from data-plane K3s manifests.

## Remaining

None.

## Merge order

Merged after PR 1a (`Infra apply`), native K3s tunnel rollout (`VPS deploy`), and PR 1b (`platform_services_host` Worker origin cutover).

## Evidence

- Verified `platform-services.ziyixi.science` live responses via K3s tunnel connector, local Bazel checks for `//infra/...`, `//platform:check`, `//tools/service-catalog/...`, `//tools/vps-bootstrap/tests:check`, `//.github/scripts:generated_config_test`, `//.github/scripts:docs_test`, and `//handoff:check`.

## After release

Run `Infra apply` to remove legacy loopback ingress rules and runtime-host data-plane Access destinations, then verify same-SHA `Personal cloud reconcile` passes with zero drift.

# Data-plane K3s cloudflared tunnel cutover and cleanup

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: infra
Check: owner: verify origin cutover PR 1b and hostPort cleanup PR 2 complete with zero-drift reconcile

## Remaining

1. Verify `Deployment/platform-services-tunnel` rolls out via `VPS deploy` (`2/2 Ready`) with its Secret converged automatically by `k3s-sync-services-tunnel`.
2. Land PR 1b switching Worker origins (`CODEX_EXECUTOR_ORIGIN`, `NEWSLETTER_ORIGIN`, and `kv-store` consumers) to `platform_services_host`, verify all callers healthy, then land PR 2 removing legacy loopback data-plane routes and `hostPort` bindings (and follow up with Renovate tracking).

Archive this file once steps 1–2 are completed.

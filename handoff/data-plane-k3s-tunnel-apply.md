# Data-plane K3s cloudflared tunnel cutover and cleanup

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: infra
Check: owner: verify origin cutover PR 1b and hostPort cleanup PR 2 complete with zero-drift reconcile

## Remaining

1. Land PR 2 removing legacy loopback data-plane routes (`/api/codex/v1/`, `/api/kv/v1/`, `/api/newsletter/v1/`) and `hostPort` bindings (`18766`/`18767`/`18768`), apply Cloudflare infra, and verify zero-drift reconcile.

Archive this file once step 1 is completed.

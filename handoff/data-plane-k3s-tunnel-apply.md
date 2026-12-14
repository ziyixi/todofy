# Data-plane K3s cloudflared tunnel apply and cutover

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: infra
Check: owner: dispatch Infra apply for platform_services tunnel, deploy platform-services-tunnel on K3s, then land origin cutover and hostPort cleanup PRs

## Remaining

1. Complete `handoff/hpke-recipient-rotation.md` first if `VPS_BOOTSTRAP_CERT` has not yet been rotated to the HPKE recipient public key.
2. Read the `expect=...` line printed by `Personal cloud reconcile` on `main` after the pre-apply PR merges (creating `platform_services` tunnel, tunnel config, and CNAME, and updating `destinations` on `codex_gateway`, `kv_store`, and `newsletter-console`).
3. Dispatch `Infra apply` on `main` with that `expect` value and `export_handoff: true` + `export_recipient_sha256: <fingerprint>`, then decrypt `platform-services-bootstrap.hpke` locally to obtain the data-plane connector token.
4. Create `Secret/platform-services-tunnel` (`token` key) in namespace `personal-cloud` on K3s and apply `platform/k3s/services-tunnel`, verifying both replicas reach Ready (`2/2`) and the tunnel shows Healthy in Cloudflare Zero Trust.
5. Land PR 1b to switch generated Worker origins (`CODEX_EXECUTOR_ORIGIN`, `NEWSLETTER_ORIGIN`, and `kv-store` consumers) from `platform_runtime_host` to `platform_services_host`, verify production health across all callers, and then land PR 2 to remove the legacy host-loopback data-plane routes and `hostPort` bindings (and enable Renovate tracking of `platform/versions.json` afterwards).

Archive this file once steps 1–5 are completed.

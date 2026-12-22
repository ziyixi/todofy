# Move the VPS releases to Flux

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: platform
Check: owner: none; done when the two retired tunnel addresses have left infra_state.py

The owner decided on 2026-12-21 that Flux takes over the VPS releases from our own release daemon. How it works is in
[platform/flux](../platform/flux/README.md), what Deploy publishes in [flux-release](../tools/flux-release/README.md).

## Done

- Every VPS service is one unit: Deploy pushes `platform/k3s/<service>` at the released commit to
  `ghcr.io/ziyixi/todofy-platform:release-<service>`, attests it and waits for the running Pod. `rollout.json` and
  `platform/intent.toml` are gone; `reconcile` only checks the VPS.
- Newsletter finishes its running step when its Pod stops ([drain](../newsletter/docs/deployment-drain.md)).
- The Platform daemon keeps its status API and its operations channel; it releases nothing.
- K3s is upgraded by its own upgrade image ([K3s](../platform/flux/README.md#k3s)); every version first moves a
  throwaway machine in the clean-host drill.
- The runtime API and the Kubernetes API are reached through the cluster's tunnel. The host's connector serves nothing.
- A new host is installed with Flux ([installer](../tools/vps-bootstrap/README.md)).
- The running services were switched on 2026-12-22, one after the other. The host already ran the pinned K3s, so the next
  version is the first its Job installs there. Fleet reports a host older than the pin.
- The release and host converge interfaces are removed ([retired messages](../proto/README.md)).
- The retired host programs are removed from the server, and the former tunnel is no longer declared.

## Remaining

1. **Delete the former tunnel.** Its removal is a deletion, so Infra auto apply stops and the gated Infra apply does it
   ([Retiring an app](../infra/README.md#retiring-an-app)).
2. **The two addresses it leaves.** `cloudflare_zero_trust_tunnel_cloudflared.platform` and
   `cloudflare_zero_trust_tunnel_cloudflared_config.platform` then leave `PLATFORM_OBJECTS` in
   `infra/scripts/infra_state.py` and `.github/scripts/infra_guard.py`.
3. **The report's spare name.** `cloudflared_platform` leaves the unit names of
   `proto/fleet/telemetry/v1/host_report.proto` and its generated schema once no host reports it.

## Rules to keep

- K3s's upgrade Job is the one workload with the host as root (owner, 2026-12-22): only K3s's own image and official
  versions, no code of ours in it.
- A service whose release fails must not hold back another: no `dependsOn` between services, no shared
  `Kustomization`.
- A private application's pause holds only that application.
- Second copies of backups stay with the Storage Worker; no VPS job reads or writes Cloudflare storage for them.

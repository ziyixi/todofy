# Move the VPS releases to Flux

Branch: claude/project-thread-6kii5b
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner decided on 2026-12-21 that Flux takes over the VPS releases from our own release daemon. How it works is in
[platform/flux](../../../platform/flux/README.md), what Deploy publishes in [flux-release](../../../tools/flux-release/README.md).

## Done

- Every VPS service is one unit: Deploy pushes `platform/k3s/<service>` at the released commit to
  `ghcr.io/ziyixi/todofy-platform:release-<service>`, attests it and waits for the running Pod. `rollout.json` and
  `platform/intent.toml` are gone; `reconcile` only checks the VPS.
- Newsletter finishes its running step when its Pod stops ([drain](../../../newsletter/docs/deployment-drain.md)).
- The Platform daemon keeps its status API and its operations channel; it releases nothing.
- K3s is upgraded by its own upgrade image ([K3s](../../../platform/flux/README.md#k3s)); every version first moves a
  throwaway machine in the clean-host drill.
- The runtime API and the Kubernetes API are reached through the cluster's tunnel. The host's connector serves nothing.
- A new host is installed with Flux ([installer](../../../tools/vps-bootstrap/README.md)).
- The running services were switched on 2026-12-22, one after the other. The host already ran the pinned K3s, so the next
  version is the first its Job installs there. Fleet reports a host older than the pin.
- The release and host converge interfaces are removed ([retired messages](../../../proto/README.md)).
- The retired host programs are removed from the server and the former tunnel is deleted, with the code that did both
  and the names it left in the infrastructure checks and the report.
- `k3s-enable-kv-store` and the separate `kv-store-storage` directory are gone: Flux delivers the runtime's list of
  workloads, and the installer creates the volume.

## Later

- Fleet's words for the former change codes (`fleet/web/src/names.ts`) can go once its last 32 changes hold none of them.
- The applications of the private repository can move to Flux one by one; its handoff says how.

## Rules to keep

- K3s's upgrade Job is the one workload with the host as root (owner, 2026-12-22): only K3s's own image and official
  versions, no code of ours in it.
- A service whose release fails must not hold back another: no `dependsOn` between services, no shared
  `Kustomization`.
- A private application's pause holds only that application.
- Second copies of backups stay with the Storage Worker; no VPS job reads or writes Cloudflare storage for them.

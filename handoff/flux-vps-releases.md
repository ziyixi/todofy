# Move the VPS releases to Flux

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: platform
Check: file-absent: contracts/host-converge-v1/README.md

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

## Remaining

1. **Switch the running services.** Once Deploy has released the platform (from then on the daemon leaves the service
   alone), apply `platform/flux/releases` through Private administration (`k3s-apply`; the controllers once before
   it). A service's first release job waits 20 minutes for that and is retried by the next Deploy run. The KV store
   moves first, the gateway once that has worked, then Newsletter and Platform while Newsletter is idle: the old daemon
   may apply its last release again until Flux has replaced it.
2. **K3s.** The first Job finds the host at its version and changes nothing; the next version is the first real one.
3. **Removal**, once no installed observer or daemon uses them: the release and host converge messages and their
   contract, Fleet's host converge view and `cloudflared_platform` codes, the host's own tunnel in `infra/`,
   `cloudflared` in `platform/versions.json`, Newsletter's drain HTTP interface and its key, the daemon's host port and
   write verbs, and the retired host paths in the admission policy.

## Rules to keep

- K3s's upgrade Job is the one workload with the host as root (owner, 2026-12-22): only K3s's own image and official
  versions, no code of ours in it.
- A service whose release fails must not hold back another: no `dependsOn` between services, no shared
  `Kustomization`.
- A private application's pause holds only that application.
- Second copies of backups stay with the Storage Worker; no VPS job reads or writes Cloudflare storage for them.

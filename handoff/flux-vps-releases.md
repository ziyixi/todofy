# Move the VPS releases to Flux

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: platform
Check: file-absent: tools/vps-release/deploy.py

The owner decided on 2026-12-21 that Flux takes over the VPS releases from our own release daemon. How
it works is in [platform/flux](../platform/flux/README.md). One unit moves at a time; the daemon releases the others
until the last one has moved.

## Done

- The controllers' and releases' manifests, their grants and the administration path that applies them.
- The KV store and the Codex gateway: Deploy pushes `platform/k3s/<service>` at the released commit to
  `ghcr.io/ziyixi/todofy-platform:release-<service>`, attests it and waits for the running Pod
  ([flux-release](../tools/flux-release/README.md)). The daemon, `rollout.json` and `reconcile` no longer know them; the
  status API still reports them.
- The release daemon and the Kubernetes API are reached through the cluster's tunnel. The host's connector serves nothing
  and goes with the removal.

## Remaining

1. **Switch the running services.** After a change that moves one is on `main` and Deploy has released the platform
   (from then on the daemon leaves the service alone), apply `platform/flux/releases` through Private administration. The
   service's first release job waits 20 minutes for that and is retried by the next Deploy run. The KV store moves
   first, the gateway once that has worked.
2. **Newsletter and Platform.** The daemon releases the two as a pair. Newsletter already waits for its running step when
   its Pod stops ([drain](../newsletter/docs/deployment-drain.md)); its trigger is no longer suspended for a release, and
   nothing resumes a gate any more. The host converge reads the images it expects from the daemon's release ledger, so it
   gets them from the running Deployments first.
3. **Removal.** The daemon's release code (its ops channel, status and host converge stay), the connector helper,
   `tools/vps-release`'s release client, `rollout.json` and the workflows and drills that only serve them.

## Rules to keep

- K3s keeps being upgraded by the host agent (owner, 2026-12-22): no cluster Job gets the host for it.
- A service whose release fails must not hold back another: no `dependsOn` between services, no shared
  `Kustomization`.
- A private application's pause holds only that application.
- Second copies of backups stay with the Storage Worker; no VPS job reads or writes Cloudflare storage for them.

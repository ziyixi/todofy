# Move the VPS releases to Flux

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: platform
Check: file-absent: tools/vps-release/deploy.py

The owner decided on 2026-12-21 that Flux takes over the VPS releases from our own release daemon and host agent. How
it works is in [platform/flux](../platform/flux/README.md). One unit moves at a time; the daemon releases the others
until the last one has moved.

## Done

- The controllers' and releases' manifests, their grants and the administration path that applies them.

## Remaining

1. **KV store.** Deploy renders it from a Kustomize directory of its own, pushes
   `ghcr.io/ziyixi/todofy-platform:release-kv-store`, attests it with `actions/attest-build-provenance` and waits for
   the observed release (`verified_snapshot` in `tools/vps-release/deploy.py`) without calling `CreateRelease`. The
   daemon, `rollout.json` and `reconcile` stop knowing the KV store in the same change; the status daemon keeps
   reporting it, from the same `kv-store-release` ConfigMap and Pod annotations.
2. **Codex gateway, then Newsletter with Platform.** Newsletter's drain moves into the Pod (`preStop` and a long
   grace period, `Recreate`).
3. **Host upgrades.** K3s and the connector stop being upgraded by our own agent. Running a cluster job with root on
   the host needs the owner's word first.
4. **Removal.** The daemon's deployment package (its ops channel and status stay), the host agent, the connector
   helper, `tools/vps-release`, `rollout.json` and the workflows and drills that only serve them.

## Rules to keep

- A service whose release fails must not hold back another: no `dependsOn` between services, no shared
  `Kustomization`.
- A private application's pause holds only that application.
- Second copies of backups stay with the Storage Worker; no VPS job reads or writes Cloudflare storage for them.

# Release the KV store through Flux

Branch: claude/project-thread-6kii5b
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

- `platform/k3s/kv-store` is a Kustomize directory of its own; `release.properties` is the only file a release fills in.
- `tools/flux-release` and `.github/actions/deploy-flux`: check the commit, push the directory, attest it, move the tag
  Flux reads, wait for the running Pod, record the receipt.
- The release daemon, `rollout.json`, `tools/vps-release`, the bootstrap bundle and `deploy-vps` no longer handle the KV
  store. The daemon skips an old `rollout.json` entry for it instead of refusing the file.
- The drill renders the new directory too, so the admission policy is still tried on its Pods.

## Evidence

- The directory's render, compared with what the daemon renders for the same commit and image: the same objects, apart
  from `phase: activated` in the release ConfigMap and three Pod annotations that nothing reads.
- Push and tag move tried with the pinned CLI against a local registry: both tags name the same digest.

## After release

In this order: the platform release that lets go of the KV store, then `platform/flux/releases` through Private
administration. The Pod restarts once. Check that Deploy's `kv-store-deploy` recorded its receipt and that Fleet shows
the KV store ready. The stages after this one are in [flux-vps-releases](../../../handoff/flux-vps-releases.md).

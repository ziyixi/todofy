# Release the Codex gateway through Flux

Branch: claude/project-thread-6kii5b
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

- `platform/k3s/codex-gateway`, its two objects in `platform/flux/releases` and its Deploy job, like the KV store's.
- The release daemon releases only the Newsletter engine with the Platform runtime. Its one-service path, the matching
  `rollout.json` unit and the release client's `--codex-gateway-image` and `--gateway-only` are gone.
- The bootstrap bundle no longer installs the gateway. A rebuilt host lists it as missing until Flux releases it.

## Evidence

The directory's render, compared with the daemon's for the same commit and image: the same three objects, apart from
`phase: activated` in the release ConfigMap and three Pod annotations that nothing reads.

## After release

In this order: the platform release that lets go of the gateway, then `platform/flux/releases` through Private
administration. The Pod restarts once, which ends open model turns as every gateway release does. Check that Deploy's
`codex-gateway-deploy` recorded its receipt and that Fleet shows the gateway ready with a valid login.

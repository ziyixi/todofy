# Reach the release daemon and the Kubernetes API through the cluster's tunnel

Branch: claude/project-thread-6kii5b
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

- The two control hostnames (the runtime host with its operations path, and the Kubernetes API) point at the tunnel
  whose two connector Pods already serve the Codex gateway, the KV store and the Newsletter console. Each route keeps
  its own Access audience and reaches the in-cluster Service.
- The host's older tunnel keeps running with no routes. Its connector, its upgrade bridge and its units go together with
  the host agent ([flux-vps-releases](../../../handoff/flux-vps-releases.md)).
- The reconcile's routine repair covers only the two DNS records now; Infra auto apply converges the routes.

## Order

The apply adds the routes, then moves the DNS records, then empties the old tunnel (`depends_on`). Infra auto apply runs
it by itself after the merge, because it only updates objects.

## After release

Private administration `k3s-check` reaches the API, Deploy's next platform release reads the daemon's status, and Home's
operations probe answers. When one of them does not, the owner's SSH connector still reaches the host, and reverting the
change restores the routes without the VPS.

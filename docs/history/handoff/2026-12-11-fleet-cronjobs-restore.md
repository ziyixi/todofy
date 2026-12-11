# Restore the observer's CronJob list and drop Fleet's per-app VPS adapters

Branch: claude/project-thread-jczo2x
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `platform/k3s/observer-discovery/rbac.yaml` lists CronJobs again (reverts #481). Private administration applied the
  release scope that holds `batch cronjobs list` on 2026-12-11 13:21Z, so the platform release may write the role.
- `fleet/worker/src/ops.ts` drops `NewsletterOps` and `CodexGatewayOps`: Home binds the generic `VpsOps` (props
  `{ app }`) since its release on 76bd798, so no binding names them. The Worker test and
  `contracts/ops-v1/IMPLEMENTATION.md` no longer mention them.

## Remaining

- None for this change. Live check after release: Fleet's inventory state `observed` with CronJob rows, Fleet status
  without `workload_inventory_incomplete`.

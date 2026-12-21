# Run the VPS release client from the workflow revision

Branch: fix/current-vps-release-client
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Use the workflow revision for all three deployment clients and pass each recorded source SHA separately. Keep image digests, release identity and the rollout ledger bound to that source.

## Evidence

All 15 local Bazel targets passed, covering workflow audit, the VPS client, cloud release, documentation and handoffs. The client dependency query had no target from any of the four workload trees. Check the next main Deploy and the VPS reconciliation result.

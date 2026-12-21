# Run the VPS release client from the workflow revision

Branch: fix/current-vps-release-client
Status: in-progress
Updated: 2026-12-21

## Work

Use the workflow revision for all three deployment clients and pass each recorded source SHA separately. Keep image digests, release identity and the rollout ledger bound to that source.

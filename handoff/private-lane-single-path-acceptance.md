# Accept the private lane as the only private release path

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: private-lane, ci
Check: owner: delete unused GitHub repository variables PRIVATE_LANE and KV_STORE_DEPLOY_ENABLED

## Done

CI no longer releases the private application; the Private lane is the only path
(`docs/history/handoff/2026-12-08-private-lane-single-path.md`). Observed after the merge on 2026-12-08: main CI had no
private release job, and the lane run and its reconcile settled.

## Remaining

1. The owner deletes the repository variables `PRIVATE_LANE` and `KV_STORE_DEPLOY_ENABLED`, which nothing reads (the
   second since every VPS service releases through `VPS_DEPLOY_ENABLED`). GitHub asks the owner to confirm access (a
   passkey) before it deletes a variable.

Archive this file once item 1 is observed.

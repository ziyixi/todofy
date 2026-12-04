# Accept the private lane switch in old mode

Branch: none
Status: follow-up
Updated: 2026-12-04

## Done

The switch `PRIVATE_LANE` (unset means `old`) decides whether CI or the Private lane releases the private application
and redeploys Home for its private inputs (`docs/history/handoff/2026-12-04-private-lane-switch.md`). Both branch
rehearsals passed. On the landing `main` push (9b970f13) Changes printed `PRIVATE_LANE_MODE mode=old`, both private
lane jobs in CI were skipped, and the lane run it triggered took old mode and reported `agree=true`.

## Remaining

1. The lane's first daily run logs `old_mode_schedule` and does nothing else.

## After release

Reconciliation follows the lane (`docs/history/handoff/2026-12-04-private-lane-reconcile.md`). Keep `PRIVATE_LANE`
unset until the owner's go after the drill in `handoff/private-lane-reconcile-acceptance.md`, and dispatch Private lane
on `main` without inputs right after setting `new`. After the owner sets `new`: the first `main` push shows the
marker, the lane releases when the plan selects it and prints `PRIVATE_LANE_SETTLED`. Rollback: set
`PRIVATE_LANE=old` and follow the runbook in `docs/ci-cd.md`; to remove the change, revert the squash commit after
setting `old`.

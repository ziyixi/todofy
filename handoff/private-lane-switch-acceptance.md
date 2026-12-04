# Accept the private lane switch in old mode

Branch: none
Status: follow-up
Updated: 2026-12-04

## Done

The switch `PRIVATE_LANE` (unset means `old`) decides whether CI or the Private lane releases the private application
and redeploys Home for its private inputs (`docs/history/handoff/2026-12-04-private-lane-switch.md`). Both branch
rehearsals passed.

## Remaining

1. On the landing `main` push, in old mode: Changes prints `PRIVATE_LANE_MODE mode=old`; `Private deploy` and `Build
   Home artifact for private publication` run exactly as before for the run's plan; both private lane jobs in CI are
   skipped; the lane run it triggers takes old mode and reports `agree=true`.
2. The lane's first daily run logs `old_mode_schedule` and does nothing else.

## After release

Keep `PRIVATE_LANE` unset until reconciliation follows the lane (`handoff/private-lane-reconcile.md`); set `new`
only on the owner's go after that change's drill, and dispatch Private lane on `main` without inputs right after. After
the owner sets `new`: the first `main` push shows the marker, the lane releases when the plan selects it and prints
`PRIVATE_LANE_SETTLED`. Rollback: set `PRIVATE_LANE=old` and follow the runbook in `docs/ci-cd.md`; to remove the
change, revert the squash commit after setting `old`.

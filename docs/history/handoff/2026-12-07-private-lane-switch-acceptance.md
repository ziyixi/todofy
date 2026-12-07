# Accept the private lane switch

Branch: none
Status: merged
Archived: 2026-12-07

## Done

The switch `PRIVATE_LANE` decides whether CI or the Private lane releases the private application and redeploys Home
for its private inputs (`docs/history/handoff/2026-12-04-private-lane-switch.md`); unset meant `old` when it landed
and means `new` since the private lane became the default. Both branch rehearsals passed. On the landing `main` push
(9b970f13) Changes printed `PRIVATE_LANE_MODE mode=old`, both private lane jobs in CI were skipped, and the lane run
it triggered took old mode and reported `agree=true`.

- The item "the lane's first daily run logs `old_mode_schedule`" could not happen: the owner set `PRIVATE_LANE=new`
  on 2026-12-04 (21:37 PT), before the lane's first daily run, and it stays `new`.
- In its place, the lane's first daily runs in new mode proceeded as `select` and `admit` decided and settled with
  `release=false` (47576756096 on 2026-12-05, 47709977501 on 2026-12-06), and their reconciles (47577055904,
  47710086257) concluded green, as `docs/ci-cd.md` describes.
- The lane runs CI started since took new mode (CI's marker succeeded) and released when the plan selected a release,
  first in 47485699473 at 9f3cb2ae (`PRIVATE_LANE_SETTLED release=true redeploy=false home=current`); 47705161710 at
  7826b94d also redeployed Home (`redeploy=true home=digest`). The full list is in `docs/history/handoff/2026-12-07-private-lane-default.md`.

## Remaining

- None. What stays open after the lane took over (the first failed lane run and Home's reconcile lookback) is in
  `handoff/private-lane-reconcile-acceptance.md`.

## After release

Reconciliation follows the lane (`docs/history/handoff/2026-12-04-private-lane-reconcile.md`). `PRIVATE_LANE=new` is
set and stays set; unset means `new` as well. Rollback: set `PRIVATE_LANE=old` and follow the runbook in
`docs/ci-cd.md`; to remove the change, revert the squash commit after setting `old`.

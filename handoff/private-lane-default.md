# Release the private application through the private lane by default

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-07

## Done

- `PRIVATE_LANE` unset or empty now means `new`: `private_lane.DEFAULT_MODE` is `new`, and the literal defaults kept
  equal to it change with it: Personal cloud reconcile's job-level condition (`(vars.PRIVATE_LANE || 'new')`, twice)
  and the Private lane's concurrency group (`(vars.PRIVATE_LANE || 'new') != 'new'`: an unset daily run joins
  `main`'s group, as a new-mode one did; `old` and any value Actions does not compare equal to `new` (it ignores
  case) still take a group of their own, while a case variant such as `NEW`, which `select` refuses, joins `main`'s
  group, as it did before).
- CI's mode step, the lane's `select`, reconcile's `standing` step and the private revision check read the variable
  through `private_lane.mode`, so they follow the default. `old` stays a valid value and the rollback; any other value
  still fails `PRIVATE_LANE_MODE_INVALID`. CI's job conditions read the mode step's output (`old` or `new`), not the
  variable, and are unchanged; `metrics.py lane` takes a run's mode from its marker job and is unchanged.
- The owner set `PRIVATE_LANE=new` on 2026-12-04 (21:37 PT) and keeps it, so nothing changes in behaviour; deleting
  the variable later keeps new mode, and `old` stays the rollback.
- Tests: the default-mode rows flip (unset or empty is new), every old-mode row now gives `old` explicitly, and new rows
  check that with `old` set reconcile's condition decides every event as before it followed the lane and the lane's
  concurrency group as before this change. Every mode reader still reads the same variable.
- `docs/ci-cd.md`: unset means `new` and `old` is the rollback; "Know a delivery is done" in new mode (`CI gate` green,
  then `Private lane settled`, then the same-SHA reconcile that lane run started); the rollback (set `old` on any day,
  follow the steps, then revert); the replay rule (a `busy` deferral is replayed by the lane's daily run at 15:23 UTC
  or a dispatch; never `Re-run failed jobs` on a lane run). The drill and every sentence that kept the variable unset
  until it are gone.
- Since #277 `admit` no longer defers a release for the weekly freeze. The comments in `private_lane.py` and
  `private-deploy.yml` and `docs/ci-cd.md` now say so (`busy` is the only deferral; `freeze` stays an accepted value
  and still holds the old-mode read-only check), and the rollback no longer waits for a weekday outside the freeze.
  No behaviour changes.
- The two acceptance follow-ups record the evidence below; the switch acceptance has nothing left and is archived
  (`docs/history/handoff/2026-12-07-private-lane-switch-acceptance.md`). The shadow acceptance is archived too
  (`docs/history/handoff/2026-12-07-private-lane-shadow-acceptance.md`): the go/no-go its counts fed was waived when
  `new` was set, and shadow runs return only after a rollback to `old`.

## Remaining

1. Branch CI green.
2. After the squash merge: the merge's CI shows `Private deploy` and `Build Home artifact for private publication`
   skipped and `Private release in the private lane` succeeded; the lane run at the merge commit runs in new mode and
   settles (`PRIVATE_LANE_SETTLED`); the reconcile that lane run starts is green and the private revision check
   reports the pin settled.
3. Then the next change of this series: require the pinned private revision on the private `main`, forward only, and
   a current `main` at release time.

## Merge order

On `main` after the reconcile change (#262), the lane infrastructure source fix (#271) and the admit change (#277);
rebased on 9136cccd. It deploys nothing by itself and needs no secret, environment or variable change:
`PRIVATE_LANE=new` is already set. Rollback: the owner sets `PRIVATE_LANE=old` (any day) and follows the rollback steps
in `docs/ci-cd.md`; then revert the squash commit, leaving `old` set until the revert has landed.

## Evidence

The lane in new mode, observed through the Actions API (run IDs; `PRIVATE_LANE=new` since 2026-12-04 21:37 PT):

- First new-mode lane run 47484711082 settled with `release=false`; its reconcile 47484794215 failed only the
  infrastructure comparison (`RECONCILE_SOURCE_UNVERIFIED`), fixed by #271 (9f3cb2ae).
- First real release through the lane: 47485699473 at 9f3cb2ae (2026-12-05 05:48 UTC): `admit` with
  `release_required=true`, `Private deploy` green, `PRIVATE_LANE_SETTLED release=true redeploy=false home=current`;
  its reconcile 47486245034 green (infrastructure too); the CI-triggered reconcile 47485699463 skipped.
- 2026-12-05 to 12-07 UTC: 13 lane runs, all successful and settled. Releases at 56009e09 (47488932072), 234173ff
  (47503611690), 9bcb6335 (47540601755), 8c577042 (47635882560), 01cafe9f (47643314291), 36f810f6 (47655905244),
  7826b94d (47705161710, the lane redeployed Home: `redeploy=true home=digest`) and 9136cccd (47719498994).
- Daily lane runs 47576756096 (12-05) and 47709977501 (12-06) settled with `release=false`; their reconciles
  47577055904 and 47710086257 green.
- Every lane-triggered reconcile since #271 green, every CI-triggered reconcile skipped. No lane run has failed yet.

On the branch: the direct test runs and Bazel targets listed in the pull request, with the default-mode,
concurrency-group and reconcile-condition rows above; no `release:` or `recipe:` target selected.

## After release

Every private release goes through the lane: `Private lane settled` on the pin's `main` commit, then its reconcile
green. A deferred release (`busy`) is replayed by the lane's daily run or a dispatch on `main`. Rollback:
`PRIVATE_LANE=old` and the runbook in `docs/ci-cd.md`; after a rollback, set `new` (or delete the variable) and
dispatch Private lane on `main` without inputs right away.

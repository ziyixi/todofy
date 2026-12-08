# Accept reconciliation following the private lane

Branch: none
Status: follow-up
Updated: 2026-12-08

## Done

Personal cloud reconcile follows the mode in `PRIVATE_LANE`: after each Private lane run (and each CI dispatch) in new
mode, after each successful CI run in old mode, and a failed lane run fails `Require the private lane result` until a
lane run settles or defers (`docs/history/handoff/2026-12-04-private-lane-reconcile.md`). Unset meant `old` when it
landed; since the private lane became the default, unset means `new`.

- After the squash merge (8b629522), in old mode: main CI 47426536372 green; the lane run it started, 47426988708, took
  old mode, reported `agree=true` and `PRIVATE_LANE_HOME redeploy=false reason=current`; the CI-triggered reconcile
  47426988454 green; the lane-triggered reconcile 47427417653 concluded `skipped`.
- The variable drill was waived by the owner on 2026-12-04. `PRIVATE_LANE=new` was set that evening (21:37 PT) and
  stays `new`.
- The first new-mode lane run, 47484711082, settled; its reconcile 47484794215 passed `Require the private lane result`
  and the private revision check, and failed only the infrastructure comparison (`RECONCILE_SOURCE_UNVERIFIED`), which
  #271 fixed. From the first real release through the lane (47485699473, reconcile 47486245034) on, every
  lane-triggered reconcile was green, infrastructure included, and every CI-triggered reconcile skipped.
- The lane's daily runs in new mode, 47576756096 (2026-12-05) and 47709977501 (2026-12-06), settled with
  `release=false`, and their reconciles 47577055904 and 47710086257 were green.
- A lane-driven Home redeploy: 47705161710 at 7826b94d settled with `redeploy=true home=digest`, its reconcile green.
- After the private lane became the default (#286, squash 4ee972aa,
  `docs/history/handoff/2026-12-07-private-lane-default.md`): main CI 47931642023 green, with `Private deploy` and
  `Build Home artifact for private publication` skipped and `Private release in the private lane` succeeded; lane run
  47932079302 took new mode (`reason=ready`) and settled (`PRIVATE_LANE_SETTLED release=false redeploy=false
  home=current`); its reconcile 47932546184 green (`PRIVATE_LANE_RECONCILE result=success reason=settled`,
  `PRIVATE_REVISION_MATCHES_PIN`); the CI-triggered reconcile 47932079040 skipped.
- A green lane-triggered reconcile after a lane release past #302's pin: lane run 48014104381 at c8bba23a settled with
  `release=false`, and its reconcile 48014565613 was green (account inventory 0 changes,
  `PRIVATE_REVISION_MATCHES_PIN`).
- Two reconcile runs per CI completion on `main`, which halved the lookback of Home's 10-run page
  (`ACTIONS_RUNS_PER_PAGE`), are gone: reconcile no longer follows CI, only Private lane runs
  (`docs/history/handoff/2026-12-08-private-lane-single-path.md`), so a CI completion on `main` leads to at most one
  reconcile run, through its lane run.

## Remaining

1. The first failed lane run (none so far) fails `Require the private lane result` and raises Home's reconcile alert,
   and the next settled or deferred lane run's reconcile clears it.

## After release

Each settled lane run's reconcile is green and reports the pin settled, a failed one fails `Require the private lane
result` and Home's reconcile alert until a lane run settles or defers, and `metrics.py lane` shows each pin's lane run.
Rollback: revert the squash commit.

# Accept reconciliation following the private lane

Branch: none
Status: follow-up
Updated: 2026-12-08
Area: private-lane, reconcile
Check: owner: raise ACTIONS_RUNS_PER_PAGE in Home if a red reconcile is ever missed

## Done

Personal cloud reconcile follows each Private lane run on `main` that decided and each successful CI run on `main` the
lane does not follow (a dispatch), besides its daily run and its own dispatches, and a failed lane run fails `Require
the private lane result` until a lane run settles or defers
(`docs/history/handoff/2026-12-04-private-lane-reconcile.md`). Since
`docs/history/handoff/2026-12-08-private-lane-single-path.md` this is the only path, and no variable picks it.

- After the squash merge (8b629522), in the old mode of the time: main CI 47426536372 green; the lane run it started,
  47426988708, took old mode, reported `agree=true` and `PRIVATE_LANE_HOME redeploy=false reason=current`; the
  CI-triggered reconcile 47426988454 green; the lane-triggered reconcile 47427417653 concluded `skipped`.
- The variable drill was waived by the owner on 2026-12-04. `PRIVATE_LANE=new` was set that evening (21:37 PT) and
  stayed `new`.
- The first new-mode lane run, 47484711082, settled; its reconcile 47484794215 passed `Require the private lane result`
  and the private revision check, and failed only the infrastructure comparison (`RECONCILE_SOURCE_UNVERIFIED`), which
  #271 fixed. The first real release through the lane (47485699473) had a green reconcile (47486245034),
  infrastructure included. Since then, besides the lane failures below, every red reconcile run on `main` (all on
  2026-12-08, before 48014565613) failed in `Verify complete account resource registration`: five (01:24Z to 04:31Z)
  on the account inventory alone, one resource change, with `PRIVATE_REVISION_MATCHES_PIN`; five (06:20Z to 07:35Z)
  after #302's pin, with `PROVIDER_HTTP_404` and `PRIVATE_REVISION_UNAVAILABLE` (two of them also failed the
  infrastructure comparison). The reconcile run a CI push run triggers concludes `skipped`.
- The lane's daily runs in new mode, 47576756096 (2026-12-05) and 47709977501 (2026-12-06), settled with
  `release=false`, and their reconciles 47577055904 and 47710086257 were green.
- A lane-driven Home redeploy: 47705161710 at 7826b94d settled with `redeploy=true home=digest`, its reconcile green.
- After the private lane became the default (#286, squash 4ee972aa,
  `docs/history/handoff/2026-12-07-private-lane-default.md`): main CI 47931642023 green, with `Private deploy` and
  `Build Home artifact for private publication` skipped and `Private release in the private lane` succeeded; lane run
  47932079302 took new mode (`reason=ready`) and settled (`PRIVATE_LANE_SETTLED release=false redeploy=false
  home=current`); its reconcile 47932546184 green (`PRIVATE_LANE_RECONCILE result=success reason=settled`,
  `PRIVATE_REVISION_MATCHES_PIN`); the CI-triggered reconcile 47932079040 skipped.
- A green lane-triggered reconcile after a lane release past #302's pin, once the second private service had deployed
  and its identity-free `/healthz` answer was left out of the private revision check
  (`docs/history/handoff/2026-12-08-reconcile-identity-reporters.md`): lane run 48014104381 at c8bba23a settled with
  `release=false`, and its reconcile 48014565613 was green (account inventory 0 changes,
  `PRIVATE_REVISION_MATCHES_PIN`).
- A failed lane run fails `Require the private lane result` until a settled lane run's reconcile clears it. Lane runs
  47921498018 (d04b5b63, 2026-12-07 21:19Z) and 47923610125 (88519608, 21:30Z) concluded failure: the lane's Home
  deploy failed at `Select the checked source under the release lock`, and `Private lane settled` printed
  `PRIVATE_LANE_NOT_SETTLED`. Their reconciles 47923188912 and 47927890065 (`PRIVATE_LANE_RECONCILE result=failure
  reason=failure`), and 47927946179 after the select-only lane run 47926995561 (`reason=standing`), failed `Require
  the private lane result` (`PRIVATE_LANE_FAILED`). Lane run 47928510152 at 9db0bd0d settled (`PRIVATE_LANE_SETTLED
  release=false redeploy=true home=owed`), and its reconcile 47929438766 was green (`result=success reason=settled`),
  which cleared it. Home's alert itself was not observed: the red window, 21:28Z to 22:02Z, was about 34 minutes.

## Remaining

1. Follow-up (a Home change, so not here): each CI completion on `main` starts two reconcile runs, one for the CI run
   (`skipped` unless it is a successful dispatch) and one for the lane run it creates, which halves the lookback of
   Home's 10-run page (`ACTIONS_RUNS_PER_PAGE`); raise it if a red reconcile is ever missed.

## After release

Each settled lane run's reconcile is green and reports the pin settled, a failed one fails `Require the private lane
result` and Home's reconcile alert until a lane run settles or defers, and `metrics.py lane` shows each pin's lane run.
Rollback: revert the squash commit.

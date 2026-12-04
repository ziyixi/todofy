# Accept reconciliation following the private lane

Branch: none
Status: follow-up
Updated: 2026-12-04

## Done

Personal cloud reconcile follows the mode in `PRIVATE_LANE` (unset means `old`): after each successful CI run in old
mode, after each Private lane run (and each CI dispatch) in new mode, and a failed lane run fails `Require the private
lane result` until a lane run settles or defers (`docs/history/handoff/2026-12-04-private-lane-reconcile.md`).

## Remaining

1. After the squash merge, in old mode (variable unset): the merge commit's CI-triggered reconcile runs and passes as
   today; the reconcile that the lane run after it triggers concludes `skipped` (all jobs skipped).
2. The variable drill, with no CI or lane run in flight. Setting the repository variable needs the owner (Settings,
   Secrets and variables, Actions, Variables); each dispatch is the owner's or Claude's action, always of Private lane
   on `main`. Before step 1 confirm nothing is pending (`docs/ci-cd.md`, rollback step 3): the released private source
   at `main` is `main`'s gitlink, Home's newest receipt has that `private_sha`, and no CI run after it deferred Home.
   CI at `main`'s head must be green (its newest completed CI push or dispatch run succeeded); otherwise `admit`
   answers `ci_not_green` and step 1 fails with `PRIVATE_LANE_NOT_SETTLED`. Hold merges to `main` from step 1 until
   step 4 has set `old`. Steps 2 and 3 must not straddle the lane's own daily run (cron `23 15 * * *`, 15:23 UTC,
   often late; in new mode it settles, and its reconcile can clear step 2's failure before Home reads it): start
   step 2 only after that day's scheduled lane run has completed and its reconcile concluded, and before step 3
   check that no scheduled lane run ran after step 2 (if one did, repeat step 2).
   1. Set `PRIVATE_LANE=new`; dispatch with all inputs at their defaults (`force_home` false, `calibrate_base` and
      `compare_with` empty). Expect `PRIVATE_LANE_SELECT mode=new ...`, nothing to release, `PRIVATE_LANE_HOME
      redeploy=false reason=current` and `PRIVATE_LANE_SETTLED`; its reconcile runs its jobs green, prints
      `PRIVATE_LANE_RECONCILE result=success reason=settled`, and the private revision check reports the pin settled
      (`PRIVATE_REVISION_MATCHES_PIN`, or `PRIVATE_REVISION_MATCHES_RELEASE` after a pin that needed no release). If
      it prints `release=true` or `redeploy=true` instead, set `old` and stop the drill.
   2. Dispatch with `calibrate_base=<any full main commit SHA>` (other inputs at their defaults). Expect `select` to
      fail with `PRIVATE_LANE_INPUT_SHADOW_ONLY`, its reconcile to fail `Require the private lane result`
      (`PRIVATE_LANE_FAILED`), and Home to raise `actions_reconcile_failed` within about two hours.
   3. Dispatch again with the defaults. Expect `PRIVATE_LANE_SETTLED`, a green reconcile and Home clearing the item.
   4. Set `PRIVATE_LANE=old`; dispatch with the defaults. Expect `PRIVATE_LANE_SELECT mode=old ...` and its reconcile
      to conclude `skipped`.
   The owner then sets `new` only on their go after this drill, and dispatches the lane on `main` without inputs
   right after setting it (until a new-mode lane run settles, the private revision check is `RELEASE_PENDING`).
3. Follow-up (a Home change, so not here): each CI completion on `main` now starts two reconcile runs, which halves the
   lookback of Home's 10-run page (`ACTIONS_RUNS_PER_PAGE`); raise it if a red reconcile is ever missed.

## After release

After the drill, `new` on the owner's go and a lane dispatch right after it: each settled lane run's reconcile is
green and reports the pin settled, a failed one fails `Require the private lane result` and Home's reconcile alert
until a lane run settles or defers, and `metrics.py lane` shows each pin's lane run. Rollback: set
`PRIVATE_LANE=old`; to remove the change, revert its squash commit after that.

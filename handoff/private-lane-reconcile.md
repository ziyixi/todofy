# Make reconciliation follow the private lane in new mode

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- Personal cloud reconcile also starts after `Private lane` runs on `main`. Its first job decides at job level, from
  the same `PRIVATE_LANE` variable and default (`old`), which completions it follows: old mode each successful CI run
  as before; new mode each lane run that concluded success, failure, timed_out, startup_failure or cancelled, and each
  successful CI run the lane does not follow (a dispatch). Every other completion concludes `skipped`, so Home passes
  over it.
- For a lane run, `private_lane.py reconcile` reads the lane's runs and their jobs and CI's runs (`actions: read`, GET
  only) and prints `PRIVATE_LANE_RECONCILE result=<success|failure|ignore> reason=<reason>`. A run that failed (or was
  cancelled after `admit`) with no newer lane run that decided since (settled, deferred, failed, or running past
  `admit`), or a passed-over run while the newest lane run that decided failed (`standing`), runs nothing else and
  fails the new `Require the private lane result` with `PRIVATE_LANE_FAILED`; a settled or deferred run with CI green
  at its commit reconciles as after CI; anything else compares nothing.
- The daily run and CI-triggered runs read `private_lane.py standing` (`PRIVATE_LANE_STANDING mode=<m> failed=<b>`):
  in new mode a lane failure that stands fails them too while they compare everything, so the reconcile stays red
  until a lane run settles or defers. A lane run whose `admit` answered `ci_not_green` fails as well; the Require
  job's summary says to make that commit's CI green first.
- Home already watches the reconcile (`actions_reconcile_failed`, decisive conclusions only, `workflow_run` counted),
  so a failed lane run alerts through it, up to about 90 minutes after the run ends. Home's code is unchanged and the
  lane is not added to its watch list.
- `private_revision.py` reads the mode with `private_lane.mode`. New mode: the newest lane run on this `main`'s history
  whose `Private lane settled` succeeded must pin the current gitlink, even when the live sources match the pin; else
  a deferral of this pin within 36 hours that no failed lane run at the pin followed, or a CI or lane run in flight on
  `main`, is a warning (exit 0) and anything else is `RELEASE_PENDING`; a successful CI push run with no lane run
  created within an hour is `LANE_MISSING`. Old mode skips CI runs whose `Private release in the private lane`
  succeeded. It runs on schedule and after each followed lane run.
- `metrics.py lane`: CI's private jobs per mode and pin class, each pin with the lane run that followed it, lane
  releases, Home redeploys by reason, deferrals and their replays, and the acceptance criteria for removing CI's own
  private release.
- `docs/ci-cd.md`: "Reconciliation follows the mode" (with the halved lookback of Home's 10-run page, setting `new`
  and the drill), every reader of the variable, and the sentences that said nothing alerts on a lane run.

## Remaining

1. Branch CI green.
2. After the squash merge, in old mode (variable unset): the merge commit's CI-triggered reconcile runs and passes as
   today; the reconcile that the lane run after it triggers concludes `skipped` (all jobs skipped).
3. The variable drill, with no CI or lane run in flight. Setting the repository variable needs the owner (Settings,
   Secrets and variables, Actions, Variables); each dispatch is the owner's or Claude's action, always of Private lane
   on `main`. Before step 1 confirm nothing is pending (`docs/ci-cd.md`, rollback step 3): the released private source
   at `main` is `main`'s gitlink, Home's newest receipt has that `private_sha`, and no CI run after it deferred Home.
   Hold merges to `main` from step 1 until step 4 has set `old`.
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
4. On the rebased branch: in `handoff/private-lane-switch-acceptance.md` ("After release"), replace "(a later
   change)" with a pointer to this handoff, keeping that `new` is set only on the owner's go after its drill. Drop the
   branch's edit of the now archived `handoff/private-lane-switch.md` and its revert; together they change nothing.
5. Follow-up (a Home change, so not here): each CI completion on `main` now starts two reconcile runs, which halves the
   lookback of Home's 10-run page (`ACTIONS_RUNS_PER_PAGE`); raise it if a red reconcile is ever missed.

## Merge order

After the private lane switch change (#258) is on `main`; squash-merged on a weekday outside the weekly freeze. It
deploys nothing and needs no secret or environment change. Before the drill and before any `new`, the variable stays
unset. Rollback: revert the squash commit; once `new` is in use, the owner first sets `PRIVATE_LANE=old`.

## Evidence

Local only so far, on the branch commits:

- The reconcile's job-level truth table over mode x source workflow x the source run's event x conclusion x branch x
  repository (every lane run in old mode and every CI push run in new mode skipped, a CI dispatch followed in both),
  the context step's rows (settled, deferred, ci_not_green, superseded, ci_busy, shadow, rehearsal, failed, cancelled
  before and after `admit`, newer runs queued, short of `admit`, past it, settled, failed or stopped, standing
  failures), the standing step, the job list with the new job, the literal default equal to
  `private_lane.DEFAULT_MODE`, and every mode reader on one variable.
- `private_revision` rows: settled at the pin, at an older pin, MATCHES_PIN without a settled run, deferral within and
  past 36 hours (35.9 and 36.1), a failed run at the pin after its deferral, runs in flight, lane missing (59 and 61
  minutes), old mode skipping marked CI runs, fixed output; `metrics.py lane` over a synthetic snapshot and a fake
  collection.
- Direct and Bazel test runs as listed in the pull request; no `release:` or `recipe:` target selected.

## After release

After the drill, `new` on the owner's go and a lane dispatch right after it: each settled lane run's reconcile is
green and reports the pin settled, a failed one fails `Require the private lane result` and Home's reconcile alert
until a lane run settles or defers, and `metrics.py lane` shows each pin's lane run.

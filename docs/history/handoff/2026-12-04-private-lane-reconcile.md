# Make reconciliation follow the private lane in new mode

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-04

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
- In new mode the reconcile after the lane's own daily run (a lane run whose event is `schedule`) also compares every
  Worker, as the daily run does, when that run settled or deferred and `main` has not moved on, so it fails on a
  Worker drift the daily run found instead of clearing that run's failure; a passed-over daily lane run compares
  nothing and its reconcile concludes success. After a lane run CI or a dispatch started, Workers stay with CI's
  release jobs.
- Home already watches the reconcile (`actions_reconcile_failed`, decisive conclusions only, `workflow_run` counted),
  so a failed lane run alerts through it, up to about 90 minutes after the run ends. Home's code is unchanged and the
  lane is not added to its watch list.
- `private_revision.py` reads the mode with `private_lane.mode`. New mode: the newest lane run on this `main`'s history
  whose `Private lane settled` succeeded must pin the current gitlink, even when the live sources match the pin; else a
  deferral of this pin while less than 36 hours have passed since its first deferral since the settled run, or a CI or
  lane run in flight on `main`, is a warning (exit 0) and anything else is `RELEASE_PENDING`. Only a lane run at the pin
  that failed (or was cancelled after `admit`) after the pin's newest deferral ends the deferral warning; a failure
  between two deferrals ends neither, and the 36 hours still count from the first. The newest successful CI push run on
  `main`, last updated (`updated_at`) more than an hour ago with no lane run created since it started (`run_started_at`,
  less two minutes for the two clocks), is `LANE_MISSING`. GitHub moves `updated_at` after a run completed (deleting its
  logs, for one), so a later value only delays the check, and the lane run a CI completion creates always comes after
  that run started. Old mode skips CI runs whose `Private release in the private lane` succeeded and reads no
  `run_started_at`. It runs on schedule and after each followed lane run.
- `metrics.py lane`: CI's private jobs per mode and pin class, each pin with the lane run that followed it, lane
  releases, Home redeploys by reason, deferrals and their replays, and the acceptance criteria for removing CI's own
  private release.
- `docs/ci-cd.md`: "Reconciliation follows the mode" (with the halved lookback of Home's 10-run page, setting `new`
  and the drill), every reader of the variable, and the sentences that said nothing alerts on a lane run.
- `handoff/private-lane-switch-acceptance.md` ("After release") points at this handoff: `new` only on the owner's go
  after this drill, with a lane dispatch on `main` right after it.

## Remaining

- None on this branch. The checks after the merge and the variable drill are in
  `handoff/private-lane-reconcile-acceptance.md`.

## Merge order

Rebased on `main` after the private lane switch change (#258) and the secrets change (#256); squash-merged on a
weekday outside the weekly freeze. It deploys nothing and needs no secret or environment change. Before the drill
and before any `new`, the variable stays unset. Rollback: revert the squash commit; once `new` is in use, the owner
first sets `PRIVATE_LANE=old`.

## Evidence

Local only so far, on the branch commits:

- The reconcile's job-level truth table over mode x source workflow x the source run's event x conclusion x branch x
  repository (every lane run in old mode and every CI push run in new mode skipped, a CI dispatch followed in both),
  the context step's rows (settled, deferred, ci_not_green, superseded, ci_busy, shadow, rehearsal, failed, cancelled
  before and after `admit`, newer runs queued, short of `admit`, past it, settled, failed or stopped, standing
  failures), the standing step, the Workers job after lane runs (only after the lane's daily run, in new mode), the
  job list with the new job, the literal default equal to `private_lane.DEFAULT_MODE`, and every mode reader on one
  variable.
- `private_revision` rows: settled at the pin, at an older pin, MATCHES_PIN without a settled run, deferral within and
  past 36 hours (35.9 and 36.1), a failed run at the pin after its deferral, runs in flight, lane missing (59 and 61
  minutes from `updated_at`, a lane run one or three minutes before `run_started_at`, an `updated_at` moved hours
  after a lane run that settled the pin, `run_started_at` missing or invalid), old mode skipping marked CI runs, fixed
  output; `metrics.py lane` over a synthetic snapshot and a fake collection.
- Direct and Bazel test runs as listed in the pull request; no `release:` or `recipe:` target selected.

## After release

After the drill, `new` on the owner's go and a lane dispatch right after it: each settled lane run's reconcile is
green and reports the pin settled, a failed one fails `Require the private lane result` and Home's reconcile alert
until a lane run settles or defers, and `metrics.py lane` shows each pin's lane run.

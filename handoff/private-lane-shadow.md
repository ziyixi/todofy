# Run the private release lane in shadow

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- New workflow `Private lane` (`.github/workflows/private-deploy.yml`) in shadow: after each successful CI push run on
  `main` at `main`'s head, and on a dispatch, it plans the private release from the released parent as the CI run
  found it, compares Home's private catalogue and compiled policy by digest, builds Home's archive when they differ,
  runs a read-only private check and prints `PRIVATE_LANE_SHADOW ... agree=<b>` as a notice or a warning. It releases
  and deploys nothing; CI still does. Home does not watch it yet.
- The check runs only after a CI run on `main`, outside the weekly freeze, in the attempt `select` decided in, and when
  `select` answered `reason=ready`: `main` still at the run's commit and no other CI run on `main` and no Private
  operations run queued, waiting or in progress. It takes the private release lock those runs share, where a new entry
  cancels a waiting one; `private_busy` runs the shadow without the check.
- `.github/scripts/private_lane.py` makes the decisions (`DEFAULT_MODE = 'old'`); the GitHub expression evaluator
  moved into `.github/scripts/workflow_sources.py` with GitHub's semantics and self-tests.
- `docs/ci-cd.md`: workflow table row, how to calibrate, how to read the line, the shared lock, re-runs, rollback.

## Remaining

1. Branch CI green (the lane itself cannot run on a branch push).
2. After the squash merge, the merge commit's CI run triggers the lane: `select` proceeds with `reason=ready`, `plan`
   reports `release=false`, `home` answers `redeploy=false`, the read-only private check is green, the report says
   `agree=true`, and `GET deployments?environment=private` shows no new record. Queue no Private operations run while
   that lane run is in flight. If `select` answers `private_busy`, wait for the next natural `main` run.
3. Owner dispatches on `main` (exact inputs; the lander fills in the placeholders):
   - `calibrate_base=<public parent of the last pin that really released>`, other inputs empty: expect
     `lane_release=true` and `old_release=true`.
   - `compare_with=<older private commit on the private main whose catalogue or policy digest differs>`: expect
     `lane_home=true`.
   - `force_home=true`: expect `home-artifact` to upload `worker-dashboard-<tree>`.

## Merge order

After the released-private-source change (#250) is on `main`, squash-merged on a weekday outside the weekly freeze.
The next lane step (release behind a switch, default `old`) waits for at least one green private check here.

## Evidence

Local only so far, on the branch commits:

- The new tests (lane, lane workflow, evaluator) pass, including the busy, superseded and attempt guards of the
  check; the touched and listed `.github/scripts` tests fail only as they already fail at the base under the system
  Python.
- `//.github/scripts:audit_test`, `//.github/scripts:docs_test` and `//handoff:check_test` pass under Bazel;
  `tools/handoff/handoff_check.py --repo .` reports no error.
- `bazel query` finds no `release:` target and no recipe target among the changed files' reverse dependencies, and
  no path from `//dashboard:release` to `private_lane.py`.
- actionlint was not available here; the workflow parses as YAML and the tests read its jobs.

## After release

Record the shadow lines of the natural `main` runs (at least three with `agree=true`, one with `truth_home=true`) for
the go/no-go of the default flip. Rollback while the lane runs in shadow: revert the squash commit, or disable the
workflow.

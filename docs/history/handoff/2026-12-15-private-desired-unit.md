# The private application joins the desired state, and Deploy starts the private lane while it is behind

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: deploy-state, private-lane, ci

## Goal

Every other release unit sat in one desired state (`desired.json` on `deploy-state`) that Deploy converges hourly.
The private application did not: `desired.json` left it out, `releases.json` named only the parent of its newest
release record (which stays put while green commits change nothing private), and a release the lane deferred behind
the private release lock waited for the next CI push or the lane's daily run. Now it is one more unit of the same
ledger and the same controller.

## Done

- `tools/deploy-state/state.py` `private_release`: the private application runs the parent commit the newest settled
  lane run worked on (its `Private lane source <sha>` job; `Private lane settled` succeeded). A newer lane run that is
  running, deferred (`Private lane deferred`) or failed (or cancelled after admit answered) is `unverified` with its
  `run_id`. It reads the lane's 20 newest runs on main and the jobs of at most 6 that did not skip; without a settled
  one there, the newest successful private release record stands in, as before.
- `tools/deploy-state/desired.py`: unit `private` (kind `private`) should run the newest folded green commit; its entry
  names that run and `gitlink`, the private commit the commit's tree pins (read once per green commit). `judge` handles
  it like any unit; no hold applies. `lane_failure` adds the newest failed lane run of the desired commit to
  `failures` (once per run), so the same backoff (1, 2, 4 … hours, at most a day) and the same failing Deploy job
  apply. `release_plan` writes `private_deploy`/`private_source`/`private_run`.
- `.github/workflows/deploy.yml` job `Start the private lane` (`private-deploy`, `actions: write` only, after
  `services-tunnel-secret` so this run's private lock users finish first): unless a lane run is queued or running on
  main, it dispatches Private lane on main (`PRIVATE_LANE_IN_FLIGHT runs=<n>`, `PRIVATE_LANE_STARTED`). The lane picks
  its own source. `tools/bazel/ci/metrics.py` classifies the job as `private-lane`.
- `green_runs` also reads the 10 newest CI runs of the event unfiltered: the status-filtered list still lacked the CI
  run of the previous merge seven minutes after it succeeded, so the Deploy run right after it folded nothing.
- Home needs no change: its 发布 page already reads `private` from both files and counts its verdict.
- Docs: `tools/deploy-state/README.md`, `docs/ci-cd.md` (workflow table, Private lane, Desired and observed state),
  the lane workflow's and `private_lane.py`'s headers, the lane's purpose in `config/github-workflows.toml`.

## Checks

- `tools/deploy-state/tests` (test_state, test_desired, test_rollout), `.github/scripts` test_deploy_state_workflow,
  test_github_workflows, test_private_lane, test_private_lane_workflow, `tools/bazel/ci` test_metrics, ruff, mypy
  (test_python_types), actionlint and zizmor on `deploy.yml`.

## After merge

- The next Deploy record lists `private` in `desired.json` (`gitlink` set) and `releases.json` names the lane's
  settled source; 发布 counts it among the units.
- A Deploy run that finds it due while no lane run is in flight logs `PRIVATE_LANE_STARTED` and a Private lane run
  with event `workflow_dispatch` follows; one that finds a lane run in flight logs only `PRIVATE_LANE_IN_FLIGHT`.

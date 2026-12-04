# Accept the private lane's shadow runs

Branch: none
Status: follow-up
Updated: 2026-12-04

## Done

The `Private lane` workflow runs in shadow on `main` (`docs/history/handoff/2026-12-04-private-lane-shadow.md`):
after each successful CI push run it plans the private release and compares Home's private inputs as the lane
would, runs the read-only private check when nothing else holds the private release lock, and prints
`PRIVATE_LANE_SHADOW ... agree=<b>`. It releases and deploys nothing.

## Remaining

1. After the squash merge, the merge commit's CI run triggers the lane: `select` proceeds with `reason=ready`, `plan`
   reports `release=false`, `home` answers `redeploy=false`, the read-only private check is green, the report says
   `agree=true`, and `GET deployments?environment=private` shows no new record. Queue no Private operations run while
   that lane run is in flight. If `select` answers `private_busy`, wait for the next natural `main` run.
2. Dispatches on `main`, by Claude where it may dispatch or else by the owner (exact inputs; fill in the SHAs):
   - `calibrate_base=<public parent of the last pin that really released>`, other inputs empty: expect
     `lane_release=true` and `old_release=true`.
   - `compare_with=<older private commit on the private main whose catalogue or policy digest differs>`: expect
     `lane_home=true`.
   - `force_home=true`: expect `home-artifact` to upload `worker-dashboard-<tree>`.

## After release

Record the shadow lines of the natural `main` runs (at least three with `agree=true`, one with `truth_home=true`) for
the go/no-go of the default flip. Rollback while the lane runs in shadow: revert the squash commit, or disable the
workflow.

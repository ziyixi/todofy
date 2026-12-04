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

Items 1 and 2 were observed on 2026-12-04. The landing push `930b409d` and the next push `1df3bc92` each started the
lane: `reason=ready`, `release=false`, `redeploy=false`, the read-only private check green in under 20 s,
`agree=true`, and no new private release record (the second push changed Home's own code: `old_home=true`,
`lane_home=false`, `truth_home=false`). Dispatches on `main`: `force_home=true` built Home's archive
(`lane_home=true`); `calibrate_base=b9908359` (the parent of the last pin that released) planned a release
(`old_release=true`, `lane_release=true`); `compare_with` at a private commit from before the last policy change gave
`redeploy=true` and built the archive, while one after it gave `redeploy=false`. Every report said `agree=true`. A
dispatch that `main` overtook before `select` ran answered `superseded` and ran nothing else.

1. More natural `main` runs: at least three with `agree=true` in all (two so far) and one with `truth_home=true`.

## After release

Archive this file once item 1 is observed; its counts feed the go/no-go of the default flip. Rollback while the lane
runs in shadow: revert the squash commit, or disable the workflow.

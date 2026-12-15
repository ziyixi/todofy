# Deploy's in-flight checks read the plain run list

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: deploy-state

## Goal

GitHub's run listing filtered by status can lag the runs by half an hour and more (seen 12-15; the release path, Home
and the automatic infrastructure apply already stopped trusting it). Deploy's two in-flight checks still counted runs
with `status=<each in-flight status>`, so a lagging list could start a second Website release or private lane run beside
one already running.

## Done

- `.github/workflows/deploy.yml`: `Look for a website release in flight` and `Start the private lane unless a run is in
  flight` read the plain listing (`per_page=20`; the lane's on `main`) and count runs whose own `status` is not
  `completed`. Log lines (`WEBSITE_RELEASE_IN_FLIGHT runs=<n>`, `PRIVATE_LANE_IN_FLIGHT runs=<n> desired=<sha>`,
  `PRIVATE_LANE_STARTED`) are unchanged.
- `.github/scripts/test_deploy_state_workflow.py`: both steps run with a stand-in `gh`; no call carries `status=`; any
  run not completed holds the dispatch; the jq expression counts every in-flight status (when `jq` is installed).
- `tools/deploy-state/README.md`: names the two checks among the unfiltered reads.

## Checks

- `.github/scripts` test_deploy_state_workflow (16; the new test fails on the previous workflow), actionlint, zizmor
  (pedantic), ruff, doc links, handoff check.

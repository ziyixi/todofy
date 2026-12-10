# Release read-back retry

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Why

For a few seconds after a good Worker deploy, Cloudflare's deployment read can still answer with the version it served
before. On 12-10 that failed six production releases (Todofy, Mailsort, Newsletter console, Watch at 08:17Z; Model
Router and Mail Hero at 11:19Z; Mailsort and Todofy again on the rerun at 11:22Z) two seconds after `wrangler deploy`
printed the new version, and each passed on the next run.

## Change

- `tools/deploy-probes/production.sh` reads the deployment and version again after 5, 10 and 15 s while BUILD_SHA does
  not match; a split deployment or a failed read still fails at once.
- `tools/cloud-release/cloudflare.py` `verify` (the `record` step) reads the Worker again after
  `READBACK_WAITS = (5, 10, 15)` before `WORKER_CONFIGURATION_NOT_VERIFIED`.
- Tests: `.github/scripts/test_release_probes.py` (Links and Watch production checks) and
  `tools/cloud-release/tests/test_drift_acceptance.py` cover a lagging read that settles and one that stays.

No release graph changes: both scripts run from the workflow's checkout.

## Next

Nothing. Carried by the next branch's own handoff: none.

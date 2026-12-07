# Close the operations automation follow-ups

Branch: claude/ops-closeout
Status: merged
Updated: 2026-12-07
Archived: 2026-12-07

## Done

- Archives the two operations follow-ups whose checks passed:
  `docs/history/handoff/2026-12-07-ops-duet-stubs-paste.md` and `docs/history/handoff/2026-12-07-ops-live-checks.md`.
- `personal-mcp/docs/connection.md` records that the scheduled operations round and briefs connect as the owner
  through Duet's claude.ai connectors, so no client uses the operations service token.
- `Newsletter Content Config` (`newsletter/scripts/publish_content_config.py`): a GitHub read makes up to five
  attempts (waits of 2, 5, 15 and 30 s) and retries a connection lost mid-response (`http.client.HTTPException`).
  The failure line carries a release error's fixed reason (at most an HTTP status); any other error still prints the
  generic line. The publish job's limit rises from 5 to 10 minutes for its reads' longer worst case.
  `handoff/content-config-retry.md` keeps the week's check.
- Branch CI runs the Newsletter checks and `CI gate`; it merges on the green SHA.

## Evidence

- `//newsletter/tests:test_content_config_workflow`, `//newsletter/tests:test_image_release` and the Newsletter ruff
  check and format tests pass locally. The tests cover a longer gateway outage, the five-attempt bound, a connection
  lost mid-response, and `main` printing only fixed reasons.
- An adversarial review of the diff found three documentation errors and two script gaps (the publish limit and
  mid-response losses); all are fixed here.

## After release

Nothing deploys. The next Content Config runs on `main` are the check (`handoff/content-config-retry.md`).

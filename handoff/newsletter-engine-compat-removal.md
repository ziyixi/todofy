# Remove newsletter Step 2 compatibility shims after rollout

Updated: 2026-12-24
Area: newsletter, dashboard, fleet, platform
Check: agent: confirm Home, Fleet, platform and live templates are on the new release and no frozen run holds the old template, then remove Step 2 shims

Step 1 stopped Home, Fleet and the platform observer from counting `packets` (`newsletter-engine-2-4`) and dropped the
retired `open` / `legend` requirement from the live mail template (`newsletter-engine-2-5`), while keeping the engine's
outgoing compatibility shims intact during rollout.

## Remaining

Once Home, Fleet, platform, the newsletter engine and live content-config templates are all deployed on the new release
and no frozen run still references the old template:

- Remove `packets` from the engine (`monitoring_status.py`, `drain.py`, `deployment_client.py`, `test_deployment_drain.py`,
  `test_monitoring_api.py`), Home (`dashboard/web/src/lib/labels.ts`, `dashboard/worker/test/items-home.test.ts`), Fleet
  (`fleet/web/src/details/NewsletterView.tsx`, `details.test.tsx`), the console (`newsletter-console/web/src/format.ts`,
  `runs.test.ts`, `web/ui_check.json`), and protocol/fixture notes (`overview.proto`,
  `contracts/newsletter-ui-v1/fixtures/overview.json`, `platform/go/observer/run_test.go`).
- Remove the retired `legend: ""` and `open: False` compatibility keys that the engine still passes into email templates.

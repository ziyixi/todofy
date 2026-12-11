# Website release: wait for Cloudflare's deployments list after an activation

Branch: claude/project-thread-nf5ilw
Status: merged
Archived: 2026-12-11

From 2026-12-11 12:16 UTC every Website release failed. The first one activated its new Worker version at 100 %
(wrangler reported success, and www served the new build identity), but Cloudflare's deployments list still named
the previous version when `deploy` read it 0.3 s later. The release failed, `rollback` read the same stale list
1 s later and concluded production still served the previous version, its baseline identity check on www then saw
the new build, and the record ended in `error`. Every later release stopped at the state gate until recovery.

## Done on this branch

- `website/scripts/release/steps.ts`: after its own activation (`deploy`, and `rollback`'s restore) a release reads
  the deployments list again while it disagrees, for about a minute (2, 5, 10, 15, 30 s, as
  `tools/cloud-release`'s readback waits), before it counts as production's answer. Reads before any activation
  are unchanged, so a production changed outside the workflow is still refused at once.
- `website/tests/unit/release-steps.test.ts`: a deployments list that lags two (deploy) and three (rollback) reads
  behind is waited for; the earlier "never settles" cases still fail.

Recovery: a manual `recovery` run on `main` found the deployments list naming the blocked version, verified it on
www and recorded it as the new baseline, so ordinary releases pass the gate again.

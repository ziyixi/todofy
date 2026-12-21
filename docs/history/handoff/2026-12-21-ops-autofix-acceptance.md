# Code-change items fixed without the owner: acceptance

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: dashboard, personal-mcp, ops
Check: owner: observe first unattended autofix PR scoped and verified end to end

Home approves escalated code changes by the private policy and a scheduled fix run in the owner's project takes them
(design: `dashboard/docs/design.md` §11, approval by the policy). Still to see on live data:

- Seen 2026-12-11: the first fix-run window took the item Home approved by the policy and explained it (a development
  change, with its pull request), and Home answers the agent's read of such an item again (#540). Still to see: a
  merge that passed the fix-run gate in Private Bazel.
- After the release of the explanation handouts: the items waiting for the owner on a guarded path or an owner-only
  rule are handed out under `explain` in the next fix-run window; each is explained (it leaves the brief's
  `needs_owner` until its days end) or stays the owner's.
- The next full brief: `fixes` lists those outcomes, Duet names each in one plain line and asks nothing; no recovered
  item or infrastructure merge makes a read speak.

## Disposition

The outstanding checks moved to `handoff/ops-automation-live-checks.md`. Consolidation does not establish live acceptance.

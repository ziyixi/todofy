# Read items Home approved by the policy

Branch: claude/ops-approval-read-1797019837
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- An approval by the policy records `by: 'policy'` on the item, which the `dashboard.ops.v1` `Approval` message does
  not carry, so the agent's `readItem` answer failed its strict wire check and `ops_item_get` answered
  `OPS_UNAVAILABLE` for every such item. The agent's item view now writes the IDL's fields only
  (`dashboard/worker/src/ops-calls.ts`); `test/ops-agent.test.ts` reads a policy-approved item through both
  connections.

## Remaining

- After the release: `ops_item_get` on a policy-approved item answers again; the fix runs' acceptance stays in
  `handoff/ops-autofix-acceptance.md`.

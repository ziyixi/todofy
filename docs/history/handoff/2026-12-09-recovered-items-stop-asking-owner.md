# Recovered inbox items stop asking the owner

Branch: claude/project-thread-6dpc9w
Status: merged
Archived: 2026-12-09

## Done

- Why: an app's weekly pipeline failed on two days, the agent escalated three critical items to `needs_owner`, and
  their conditions recovered the next evening. Home keeps such an item open for six hours after it recovers
  (`RECOVERED_CLOSE_MS`, unchanged), and until then 首页 showed 「有 3 件需要你处理」 in red with three 严重 cards and
  批准建议 buttons, and the brief named them under `owner_action_open` and `new_critical`. Nothing was left to do.
- `dashboard/worker/src/items/schema.ts` `conditionRecovered`: `active` false on an item with a condition of its own
  (object `''`, the same test as `ItemStore.recoveredOpen`; an owner's question is never active and is not recovered).
- GetOpsInbox (`ops-home.ts`) lists the live `needs_owner` items first and the recovered ones after them, each group
  critical first, then the oldest, so `needs_owner_omitted` is recovered items whenever the list holds one. The IDL
  comment of `OpsInbox.needs_owner` says so; no field or schema changed.
- Home's web app (`components/OpsCards.tsx` `ownerWaiting`) counts only incidents and live items for the strip's
  「有 N 件需要你处理」, its critical mark and the 事项 tab's badge. 首页 lists recovered items after the others under
  条件已恢复 as quiet cards (no severity mark or hairline, no action, 「已恢复，Home 会自动关闭」, or for a security
  item that Home never closes it; the decisions stay on the item's page). With nothing live it says
  「没有需要你处理的事；条件已恢复的事项列在下面。」. 事项's cards mark an open recovered item 条件已恢复.
- The brief (`items/brief.ts`): a recovered item is not `owner_action_open`, not in `needs_owner` (nor its security
  count) and not `new_critical` (nor in its list). Recovered items had no place of their own in the brief, so they are
  left out; the policy's speak lists and the ops round are unchanged.
- Design doc §11 and §19, the Home README; worker tests (inbox order and cut, brief reasons and lists) and web tests
  (strip, badge, quiet cards, cut list, 事项 marker).

## Verification

- Bazel was not available where this was written: the dashboard worker's and web app's vitest suites, `tsc --noEmit`
  for the worker (and its runtime tests' config) and the web app, eslint on the changed files, `buf format` and
  `buf lint` passed with the workspace's pinned tools; the branch's `CI gate` is the authority.
- The UI's JavaScript measured 209.7 KiB gzip with Vite outside Bazel (209.2 before this change), under its 210 KiB
  budget (`dashboard/web/scripts/js-budget.mjs`, unchanged) with about 0.3 KiB to spare: the next UI change that adds
  code likely raises it, saying why there.
- After release: an item whose condition recovered shows under 条件已恢复 on 首页 and is not counted in the strip or
  the 事项 badge; the next brief does not name it.

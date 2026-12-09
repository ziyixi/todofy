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
  `awaitsClose`: recovered and not of the security class, which Home never closes by itself (`state.ts`
  `recoveredClosable`; without a valid policy every item is of it). Only such an item stops asking the owner: a
  recovered security item still waits for the owner and counts as before.
- GetOpsInbox (`ops-home.ts`) lists the `needs_owner` items that wait for the owner first and those that await their
  close after them, each group critical first, then the oldest, so `needs_owner_omitted` is items awaiting their close
  whenever the list holds one. The IDL comment of `OpsInbox.needs_owner` says so; no field or schema changed.
- Home's web app (`components/OpsCards.tsx` `ownerWaiting`, by the summary's `security`) counts only incidents and the
  items that do not await their close for the strip's 「有 N 件需要你处理」, its critical mark and the 事项 tab's
  badge. 首页 lists those that await their close after the others under 条件已恢复 as quiet cards (a neutral 已恢复
  mark, no severity mark or hairline, no action, 「Home 会自动关闭。」; the decisions stay on the item's page). A
  recovered security item keeps its card, noted 「条件已恢复，但 Home 不会自动关闭它：看过后由你决定。」. With nothing
  else waiting it says 「没有需要你处理的事；条件已恢复的事项列在下面。」. 事项's cards mark an open recovered item
  条件已恢复, and an item's page says 条件已恢复 (was 条件已消失) for one whose condition went away.
- The brief (`items/brief.ts`): an item awaiting its close is not `owner_action_open`, not in `needs_owner` (nor its
  security count) and not `new_critical` (nor in its list). Recovered items had no place of their own in the brief, so
  they are left out; the policy's speak lists and the ops round are unchanged. A consequence: a critical item that
  opens and recovers between two full reads is never named by Duet, and Home closes it after the next full read; the
  full-read wait before that close now only keeps it on Home's pages until then (`recoveredClosable`, design §11).
- Design doc §11 and §19 (also: Home's guardrail codes and `backup_verify_due` count as recovered when absent even
  when their facts were not judged, so such an item goes quiet then too), the Home README; worker tests (inbox order
  and cut, security items, brief reasons and lists, without a policy) and web tests (strip, badge, quiet cards,
  recovered security card, cut list, 事项 marker, no marker on a closed item).

## Verification

- Bazel was not available where this was written: the dashboard worker's and web app's vitest suites, `tsc --noEmit`
  for the worker (and its runtime tests' config) and the web app, eslint on the changed files, `buf format` and
  `buf lint` passed with the workspace's pinned tools; the branch's `CI gate` is the authority.
- The UI's JavaScript measured 209.7 KiB gzip with Vite outside Bazel (209.2 before this change), under its 210 KiB
  budget (`dashboard/web/scripts/js-budget.mjs`, unchanged) with about 0.3 KiB to spare: the next UI change that adds
  code likely raises it, saying why there.
- After release: an item whose condition recovered shows under 条件已恢复 on 首页 and is not counted in the strip or
  the 事项 badge; the next brief does not name it.

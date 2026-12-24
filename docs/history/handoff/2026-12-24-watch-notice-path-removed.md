# Watch makes no tasks any more: 自动化 tells of watched pages

Branch: claude/project-thread-vk74dy
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

The second step of [flows/docs/design.md](../../../flows/docs/design.md), section 8. The first is
[One moment for both sides](2026-12-24-watch-notices-to-flows.md).

## Changes

- Watch lost its own path to Tasks: `watch/worker/src/tasks.ts` and `notify.ts`, the outbox, the binding of TaskInbox,
  `[plugins.notifications]`, the signal and counters of the ops contract that told of it, and `TOLD_BY_FLOWS_FROM`. A
  watch keeps one switch, remind or not, in the place of 紧急提醒 and 每日摘要进 Tasks.
- 自动化 keeps `start.from` in both flows: it still says from when on it tells.
- Home shows no line from Watch to Tasks and does not count Watch's reminders.
- `packages/notify-kit`, its plugin `notifications` and the fakes in `tools/notify` had no other user and are gone.

## Evidence

- Written before the merge: one real change and one real failure from after the moment, each with one task.

## Left open

The next change, once this release is verified: drop the unused table `intents` and the index `notifications_pending` in
`watch/worker/src/store.ts` (kept so that this release can be rolled back), and empty `RETIRED_BINDINGS` in
`tools/cloud-release/control.py`.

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

Seen live on 2026-12-24 with a temporary watch of a test page in this repository. The moment was 07:00Z.

- A change confirmed at 07:01:44Z: one run of `page_changed`, which asked the model, and one task at 07:06:04Z.
- A failure that began at 08:05:30Z and was the third in a row at 10:04:20Z: one run of `page_broken` and one task at
  10:06:02Z.
- Watch made no task for either. A search in Tasks for the watch's name found these two and nothing else.
- The temporary watch and both tasks are deleted. At 10:11Z Watch's status showed no change that waits for the daily
  digest, no unsent task and no failing watch, so this release leaves no reminder behind.

## Left open

The next change, once this release is verified: drop the unused table `intents` and the index `notifications_pending` in
`watch/worker/src/store.ts` (kept so that this release can be rolled back), and empty `RETIRED_BINDINGS` in
`tools/cloud-release/control.py`.

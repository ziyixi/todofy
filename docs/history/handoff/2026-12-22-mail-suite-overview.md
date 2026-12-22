# The mail suite's overview

Branch: claude/project-thread-ny1htl
Status: merged
Archived: 2026-12-22

The last of three changes that redraw the pages of the 邮件 suite, after [the daily report's
page](2026-12-22-mail-daily-report.md) and [the letters and the deliveries](2026-12-22-mail-letters-and-deliveries.md).
Mailsort binds Mail Hero here, so those two are live before this one ships.

## Done

- 总览 (`/overview` on Mailsort's host): where today's or the last seven days' mail went, when it came, 28 days by tier
  and who wrote most, with today's counts of Mail Hero and Todofy ([design](../../../mailsort/docs/design.md) §7).
- Days and hours are the browser's; the Worker answers hours, not days.
- Claude's month moved to 设置. The hand-written flow diagram and its d3-sankey dependency are gone.
- Undoing a span of the ledger tries every entry once and goes on below it, so an entry Gmail refuses is counted once.
- From looking at the released pages: Storage does not call a copy late before its first day was counted, nor a new
  app's first drill failed; Model Router says how much of the month counts toward a caller's limit; Mail Hero's cards
  have their room back; the daily report's address opens the report, with its first three recommendations.

## Remaining

- `GetMailFlow` and the daily flow counters have no reader in the web UI any more; removing them is a separate change.

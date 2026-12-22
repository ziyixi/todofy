# Letters, deliveries and events by time

Branch: claude/project-thread-ny1htl
Status: merged
Archived: 2026-12-22

The owner's look at the released mail pages (2026-12-22): the letters cannot be narrowed to a time, and the deliveries
and the events are long flat lists.

## Done

- 来信, 投递记录 and 日报's 事件 share one pattern: a chart of every day kept, in which a stretch of time is chosen, over
  dense lines for the records of that time. A line opens a window with its steps as a chart; the opaque IDs are there.
- Counts per day beside the lists: Mail Hero's `SummarizeMessages` and `SummarizeDeliveries`, Todofy's
  `SummarizeMailEvents`. They count by the days of the time zone the browser names, and `ListMessages`,
  `ListDeliveries` and `ListMailEvents` take a time as a half-open range.
- 关注 is a choice of 事件, with its count; `/attention` leads there. The states of the retired task writes are offered
  only while there is such mail.
- Shared by the three apps' Workers: the reader of an AIP-160 filter over fixed fields
  ([`field-filter.ts`](../../../proto/ts/field-filter.ts), which was Mail Hero's own) and the days of a time zone
  ([`time-zone.ts`](../../../proto/ts/time-zone.ts)). Shared by the pages: `days.ts`, `DayHistory` and `DayRecords` in
  [`packages/ui-charts`](../../../packages/ui-charts/README.md).

## Known limits

- The chart shows hours for a stretch of one or two days only once all its records are read; a day with more than a page
  of 100 letters keeps its one column until then.
- `SummarizeDeliveries` reads the deliveries' creation times without an index of their own; the table holds a few
  thousand rows.

## Checks after the merge

- On the released pages: choose 7 天, drag a stretch, search for a sender, open one line; open `/attention`.

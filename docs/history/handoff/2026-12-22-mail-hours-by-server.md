# The hours of the mail charts, counted by the server

Branch: claude/project-thread-ny1htl
Status: merged
Archived: 2026-12-22

Three follow-ups of [the mail pages' records by time](2026-12-22-mail-records-by-time.md).

## Done

- 来信, 投递 › 记录 and 日报 › 事件 draw the hours of a day or two from `SummarizeMessages`, `SummarizeDeliveries` and
  `SummarizeMailEvents`, which now take `hours_start_time` and `hours_end_time`. The pages used to count the records they
  had read, so a day with more than one page (100) had no hours until all of it was read, and a narrowed list never had
  any. `hourBins` of `ui-charts` takes the answer's hours; nothing counts records in the browser any more.
- Migration `0012_deliveries_created.sql` adds two indexes to Mail Hero's `deliveries`, by time and by state and time. It
  only adds.
- The value axis of `timeline` stands on whole numbers when every value is one, as the axis of `columns` already did.

## Checks

- On a synthetic copy with 200,000 deliveries every list and count gives the same answer before and after the migration:
  one day 34 ms → 0.4 ms, one state 1.46 s → 0.4 ms, the hours of a day 23 ms → 0.5 ms. The count of all days still scans
  the table (a scan is faster than the index there), and every other statement of the Worker keeps its plan.
- `//mail-hero/...`, `//todofy/...`, `//packages/ui-charts/...`, `//proto:check`, the pages of Home and Fleet, and the
  proto comparison with `main`.

## After the release

Nothing for the owner. Mail Hero applies the migration before its Worker goes out.

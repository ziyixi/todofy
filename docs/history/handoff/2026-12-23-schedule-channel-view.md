# Show and filter alarm channels in Home schedules

Branch: codex/schedule-channel-view
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The schedule registry includes an optional channel. Home can narrow the whole page to one channel or keep
all tasks. The day and task details, timelines and totals use the same set. Older responses remain readable.
This changes no dispatch, storage or alarm. Task text stays out of the list.

The service binding, Home conformance and page tests first failed without channel support. After repair
15 fresh targets passed, including the Worker runtime, both applications' tests, browser checks, Proto lint,
format and schema checks. The compatibility check against the branch base passed. After release, allow the
two Workers to update independently and refresh the page. No manual work is required.

# Storage sizes in a day's first hours

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Home's 用量 page read "无数据" for the R2 and Durable Object sizes in the first hours of every UTC day: Cloudflare's
  storage datasets hold no row for a day until its first sample.
- `dashboard/worker/src/usage-carry.ts` keeps the last reading of each storage line and each resource's size until a
  newer one arrives. `QuotaRow.measured_at` (new, optional) says when it was read, and the page shows that beside it.
- The reviewed query is unchanged: asking for two days would need fields nobody has checked on the live account.
- A line that has never had a reading still says "无数据".

## Evidence

- `//dashboard/worker:all`, `//dashboard/worker/test:usage-carry_test`, `//dashboard/web/...` with `ui_check`, and the
  proto checks.

## After release

- Between 00:00 and about 06:00 UTC the 用量 page shows the R2 size with yesterday's time instead of "无数据".

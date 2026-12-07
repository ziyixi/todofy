# Tasks stops writing summary tasks

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-07

## Done

- Owner request (2026-12-07): no more machine-written summary tasks. TaskJobs only counts the GTD day; the Sunday
  10:00 weekly review task (`每周回顾 YYYY-Www`) is no longer created, and Ops drops `review_age_days` and
  `review_overdue`. Plan's weekly review checklist still opens on demand through `GetWeeklyReview`; with no review
  task its footer shows nothing to finish.
- Home's daily ops digest task was already retired (#189); Home has no TaskInbox binding, so nothing else writes
  summary tasks.

## After release

- The open summary tasks that existed before this change were soft-deleted through the Tasks API on 2026-12-07.
- Check on the first Sunday after release that no weekly review task appears and Home shows no `review_overdue`.

## Evidence

- Local: tasks worker unit suite, `tsc` and eslint; workerd runtime `jobs` and `backup-runner` suites;
  planning-ui weekly review tests and `tsc`. Bazel targets left to CI.

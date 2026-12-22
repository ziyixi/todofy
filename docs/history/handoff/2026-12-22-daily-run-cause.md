# The daily run's cause on Home's warning

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- A daily edition that did not come out showed on Home as a failed job or a late edition, without the cause. The cause
  was only in the owner's console, which an unattended fix run cannot open.
- The engine answers `GET /internal/monitoring/daily-run` with the newest scheduled run's state, its reason and the
  error most of its failed steps ended with. All are fixed codes.
- The observer puts it in the fleet report (`newsletter.daily_run`), and Fleet names it on `newsletter_delivery_overdue`
  and on the daily job's `workload_job_failed`: `run_<reason>`, `step_<error>`, or `run_missing`.
- It is a route of its own because the readers of the status refuse a key they do not know, and the release daemon would
  then hold the engine as unhealthy while the two images differ.

## Merge order

None. Deploy releases Fleet, which reads the new field, before the VPS images that send it. An observer that meets an
older engine leaves the field out.

## Evidence

- `//newsletter/tests:test_monitoring_api`, `test_service`, `test_console_read`; the observer's Newsletter tests;
  `//fleet/worker/test:daily_run_test`; the lint, type and schema checks of the three.

## After release

- Fleet's report has `newsletter.daily_run` with the day's date and `ready`.
- The next edition that fails names its cause in Home's item.

# Newsletter delivery overdue by the day's 09:30 target

Branch: claude/project-thread-epkv3h
Status: merged
Archived: 2026-12-11

On 2026-12-11 the day's edition was ready at 06:28 PT but never sent (see
`2026-12-11-newsletter-trigger-release-window.md`). Fleet's `newsletter_delivery_overdue` measured a fixed 28 h since
the last accepted delivery (06:27 PT the day before), so it would have warned only at 10:27 PT; the CronJob's
`workload_job_failed` caught it instead.

## Done on this branch

- `fleet/worker/src/health.ts`: an accepted delivery is overdue when the newest due day in America/Los_Angeles has
  none: today from 09:30 there (the documented target, after the 06:00 run and the 07:00–09:00 resumptions), else
  yesterday. It compares calendar dates in the zone, so DST needs no margin; an unknown send keeps its 2.5 h rule.
- Home guidance, Fleet README, ops-v1 README and implementation notes, `docs/dashboard-state.md`: the new rule (they
  also still named 07:00).

Tests: `fleet/worker/test/report.test.ts` (09:30 boundary in summer and winter, the 2026-12-11 case, the previous
day before 09:30, the 23 h and 25 h DST days).

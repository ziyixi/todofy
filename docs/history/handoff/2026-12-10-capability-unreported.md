# Home reports a declared capability that never reports

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `tools/service-catalog/catalog.py` generates `dashboard/worker/src/capability-report.ts` region `capability-reports`:
  for each declared backup, second copy and restore drill of a public app, the status that reports its evidence and the
  counter (`last_backup_at`, `second_copy_at_ms`, `restore_drill_age_hours`, or Storage's `vps_backup_age_hours`,
  `vps_copy_age_hours`, `drill_<caller>_age_hours`). Generation refuses a declared capability whose evidence no status
  Home keeps can report. Home's own backup, second copy and drill (`by = "self"`), an `archive` backup and opt-outs
  have no row.
- Home: each digest run keeps a clock per declared capability (`state` key `capability_watch`); the digest raises
  `capability_unreported` (warning, one per source) once a fresh status has lacked the evidence for longer than its
  deadline: a backup 26 hours, a second copy 3 days, a drill 35 days. Labels, metric names and guidance on the web.
- Docs: `dashboard/docs/design.md` §5.5, `docs/service-catalog.md`.

## Evidence

- `dashboard/worker/test/capability-report.test.ts` (clocks start, keep, stop and are left alone without a fresh status;
  each deadline's edge), a digest wiring case, `tools/service-catalog/tests/test_catalog.py` (the generated rows and the
  refusal). Before release, Home's ops view showed every generated counter reported but Model Router's and Recall's
  `restore_drill_age_hours`, whose first passed drill is still ahead (Recall's comes 7 days after arming): their clocks
  start at release and stay below the 35-day deadline.

## Not covered

- Version identity is not a counter of ops-v1; each release reads it back and the daily reconcile compares it.
- The private applications' declarations live in the private repository; their rows need the private catalogue to
  carry them (a later step).

## Next

- After release: Home shows no `capability_unreported` item, and `capability_watch` holds only the two drill clocks.

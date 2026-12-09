# The private application's off-site restore check runs monthly and alerts on Home

Branch: claude/project-thread-z7oria
Status: merged
Archived: 2026-12-09

## Done

- `.github/workflows/private-ops.yml`: a schedule (`41 19 3 * *`, 19:41 UTC on the 3rd) that runs `restore-check`
  only; dispatch keeps every operation. The scheduled run is a Private operations run, so the Private lane still sees
  it as busy and defers a release behind it.
- Private pin: the private application's public `/healthz/backup` probe (checkpoint stale after 26 hours, restore
  check failed or older than 35 days) and its Home services entry, which the private lane's catalogue brings to Home.
- `docs/ci-cd.md`: the workflow table and the Private operations paragraph name the schedule.
- Tests: `.github/scripts/test_bazel_ci.py` checks the triggers and that a schedule evaluates to `restore-check` while
  each dispatch keeps its own operation.

## After release

- The private lane releases the pinned source; Home's new entry should read 200 (`ok`) from the first tick.
- One `restore-check` dispatched after the release refreshes the marker; the first scheduled run is 2027-01-03.

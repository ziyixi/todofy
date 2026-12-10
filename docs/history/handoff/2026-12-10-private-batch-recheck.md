# Pin a private batch application's monthly re-check

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- The private gitlink moves to the private PR that adds a monthly re-check to the private batch application's weekly
  run: once a month, while its promotion breaker is off, up to 200 provisional records from official text are put to
  a third, separately written prompt among altered versions of themselves; a record is made formal only when that
  prompt picks it alone and copies the passage that states it.
- The re-check is paid from what the month's budget leaves after the application's daily collection; a month cut
  short goes on in the next weekly run.

## Remaining

- None in this PR: the private PR merged first and the gitlink names its merge commit.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR; the full private suite runs here.

## After release

- `graph-release` in `private-ops.yml` ships the new engine; the store adds its one new table on the next job's
  first connection. No new secret, CronJob or route.

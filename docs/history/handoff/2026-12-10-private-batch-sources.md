# Pin a private batch application's source collection

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- The private gitlink moves to the private PR that adds the private batch application's collection job: a new
  CronJob that reads configured public sources twice a day under the collection rules (public HTTPS names only,
  socket-level address checks, robots.txt, host intervals, checked redirects, time and size limits).

## Remaining

- None in this PR: the private PR merged first and the gitlink names its merge commit.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR; the full private suite runs here.

## After release

- The application's release (`graph-release` in `private-ops.yml`) installs the new CronJob.

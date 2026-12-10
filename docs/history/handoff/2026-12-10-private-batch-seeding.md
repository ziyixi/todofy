# Pin a private batch application's report seeding

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- The private gitlink moves to the private PR that seeds the private batch application from its fixed company list:
  each company's newest annual report from a public company register, cut to its business and risk sections and
  archived with the company that filed it, then extracted and aligned by the application's daily structure job from
  its lower-priority budget tier, one company after another. Requests to the register carry the dedicated contact
  address only.
- A lower tier's spent monthly share now counts as paced instead of exhausted, so the application's budget signal
  in Home stays for a real stop.

## Remaining

- None in this PR: the private PR merged first and the gitlink names its merge commit.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR; the full private suite runs here.

## After release

- `graph-release` in `private-ops.yml` ships the new engine; the store adds its new table on the next job's first
  connection. No new CronJob or secret.

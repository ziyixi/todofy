# Pin a private batch application's structure loop

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- The private gitlink moves to the private PR that starts the private batch application's structure loop: a weekly
  identity skeleton read from a public company register, a seed list drawn once from that register and committed,
  and a daily CronJob that keeps both. Requests to the register carry a dedicated contact address, never a personal
  one.
- The application's backup bucket lists its lock rules in the order Cloudflare reads them back in, so its infra plan
  stops proposing the same update after every apply.

## Remaining

- None in this PR: the private PR merged first and the gitlink names its merge commit.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR; the full private suite runs here.

## After release

- `graph-infra-plan` in `private-ops.yml` should be clean; `graph-release` ships the new engine modules and the new
  CronJob. No new secret.

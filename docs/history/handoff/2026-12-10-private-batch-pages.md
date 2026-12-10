# Pin a private batch application's page job

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- The private gitlink moves to the private PR that adds the private batch application's page job: twice a day it
  rebuilds its derived graph from its logs and writes the pages whose content changed into its own folder of the
  notes archive, through its gateway. No model call; pages carry no run time, so an unchanged graph sends nothing.
- Writes stay under a run budget and a daily budget below the archive's per-source limit; a page the owner deletes is
  never written again.

## Remaining

- None in this PR: the private PR merged first and the gitlink names its merge commit.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR; the full private suite runs here.

## After release

- `graph-release` in `private-ops.yml` ships the new engine and its one new CronJob; the store adds its new table on
  the next job's first connection. No new secret.

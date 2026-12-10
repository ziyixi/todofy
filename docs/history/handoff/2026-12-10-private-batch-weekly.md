# Pin a private batch application's weekly check

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- The private gitlink moves to the private PR that adds the private batch application's weekly check: once a week it
  verifies its hash-chained logs and its derived graph against a replay, has a separate judging prompt audit a
  sample of the week's newly formal records, merges records judged to be duplicates, and writes a numbers-only page
  into its folder of the notes archive.
- When the audit or the duplicate rate misses its threshold, or the replay check fails, a breaker keeps new records
  provisional until a later week passes; the application's ops signals report it.
- The application's gateway gives its own jobs the ops status they already publish, at a read-only route.
- One publisher's periodic reports now count as one source: a statement repeated in its report for a later period
  makes the record formal without counting as independent confirmation.

## Remaining

- None in this PR: the private PR merged first and the gitlink names its merge commit.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR; the full private suite runs here.

## After release

- `graph-release` in `private-ops.yml` ships the new engine, its one new CronJob and the gateway route; the store
  adds its new tables on the next job's first connection. No new secret.

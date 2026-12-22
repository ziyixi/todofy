# Money app: the ledger's intake

Branch: claude/project-thread-ig4n4z
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- New app `money` ([README](../../../money/README.md), [design](../../../money/docs/design.md)): one Worker with one SQLite
  Durable Object. The owner approved the three views and the hand-over by the assistant on 2026-12-22.
- `money.feed.v1`: the write-only entrypoint `LedgerFeed` takes a range of days with the source's own totals, adds the
  rows up and replaces those days whole or refuses the call. Net worth by day goes the same way.
- `money.ui.v1`: the ledger's state, transactions by page, net worth by range and the import of an export file.
- The daily backup into `money-backups`, its copy into `money-copies`, Storage's monthly drill and the owner's restore, all
  from the shared packages ([backup](../../../money/docs/backup.md)).
- Home reads the app's state through its `Ops` entrypoint. The Access rule is in `money/app.toml`.

## Evidence

- Unit tests of the days, the checks and the status, and tests of the built Worker and object in workerd: the hand-over,
  the owner API, and a backup copied, lost and restored.
- The page is a line of text for now.

## After release

What follows the first release is in [money-ledger-checks](../../../handoff/money-ledger-checks.md).

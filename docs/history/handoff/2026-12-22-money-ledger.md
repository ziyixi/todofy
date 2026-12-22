# Money app: the ledger's intake and its page

Branch: claude/project-thread-ig4n4z
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- New app `money` ([README](../../../money/README.md), [design](../../../money/docs/design.md)): one Worker with one SQLite
  Durable Object. The owner approved the three views and the hand-over by the assistant on 2026-12-22.
- `money.feed.v1`: the write-only entrypoint `LedgerFeed` takes a range of days with the source's own totals, adds the
  rows up and replaces those days whole or refuses the call. Net worth by day goes the same way.
- Personal MCP's `ledger_replace_days` and `ledger_replace_net_worth` ([README](../../../personal-mcp/README.md)) call it over
  the binding `MONEY_FEED`. They hand days over and read nothing back but the app's own check.
- `money.ui.v1`: the ledger's state, transactions by page, net worth by range and the import of an export file.
- The daily backup into `money-backups`, its copy into `money-copies`, Storage's monthly drill and the owner's restore, all
  from the shared packages ([backup](../../../money/docs/backup.md)).
- The page: the flow from income to categories and to the accounts savings went to, why a stretch of months cost more or
  less than another, and net worth split into own savings and the rest; a click opens what is behind each mark. It is
  light only, on the shared charts, whose `flow` can now glide to new amounts (`moving`).
- Home reads the app's state through its `Ops` entrypoint. The Access rule is in `money/app.toml`.

## Evidence

- Unit tests of the days, the checks and the status, and tests of the built Worker and object in workerd: the hand-over,
  the owner API, and a backup copied, lost and restored.
- Tests of every sum the page makes, of the page itself against an invented ledger of two years, and the built page in
  Chromium (`ui_check`). Looked at by eye at 1440 and 390 pixels.

## After release

What follows the first release is in [money-ledger-checks](../../../handoff/money-ledger-checks.md).

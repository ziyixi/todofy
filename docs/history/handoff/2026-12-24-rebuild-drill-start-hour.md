# The rebuild drill no longer fails by the hour it starts

Branch: claude/project-thread-oqj00d
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

The drill also failed when a table on an app's list of what does not come back (`lost`) did come back whole. For some
tables that depends on when the drill starts: receipts that expire after a day, a count per UTC hour or day, a cached
answer. From 05:12 to at least 08:12 UTC `MailsortState requests`, `WatchState robots`, `ledger` and `check_hours` came
back, and every open pull request that runs the drill was red. Storage's `namespace_days` had done the same to the New account drill.

## Changes

Such a table stands in `report.json` (`cameBack`) and fails nothing. A row that is gone without a reason still fails the
drill.

## Evidence

Failing runs at 05:12, 07:12 and 08:12 UTC name only these tables and no missing row.

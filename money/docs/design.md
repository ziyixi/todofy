# Design

The app answers three questions the owner's finance app does not ([README](../README.md)). It keeps its own copy of the
ledger, because the finance app has no public interface: only an assistant the owner signed in can read it.

## Hand-over

```mermaid
flowchart LR
  Source["Finance app"] -->|read by| Assistant["Assistant, once a day"]
  Assistant -->|days, transactions, totals| Mcp["Personal MCP"]
  Mcp -->|LedgerFeed binding| Money["money Worker → MoneyState"]
  Owner -->|export file, once| Money
  Home -->|Ops binding| Money
```

The assistant pushes; the app never asks. Personal MCP passes a call to the `LedgerFeed` entrypoint
([money.feed.v1](../../proto/money/feed/v1/ledger_feed.proto)), which has no public route, takes only the
`personal-mcp` source and gives nothing back but counts and the newest missing days.

- **A call replaces a range of days.** `ReplaceLedgerDays` brings every transaction of the range (up to 93 days, 500
  rows). What those days held before goes away in the same transaction. A repeated call is harmless, and a transaction
  whose identifier, day, amount or category changed at the source leaves nothing behind.
- **The totals must agree.** The call carries the source's own count, income and spending, which the assistant reads
  from a different call than the rows. The app adds the rows up and refuses everything on a difference: a row the
  assistant dropped, repeated or mistyped shows up here. The source leaves excluded categories out of some totals, so
  the rows may agree with or without them, but both totals under one reading.
- **A sudden drop is refused.** Days that held 20 transactions or more and would keep fewer than half (`too_few`) are
  left as they are, whatever the totals say: an empty answer from the source agrees with itself.
- **Gaps fill themselves.** An accepted call answers the newest range of missing days before it, which the next daily
  run hands over too.
- **Net worth** comes by day as assets and debts (`ReplaceNetWorthDays`). Days need not be complete: month ends are
  enough for the past.

A refusal is an Error with a code and nothing else; the app keeps the last code and its time until the next accepted
call, and the page shows it.

## History

The daily hand-over covers recent days. Older ones come from the finance app's export file, which the page reads in the
browser and sends to `ImportLedger` a year at a time; each import replaces its days whole, like a hand-over. An export has
no identifiers, so a transaction the bank later moves from an imported day into a handed-over day can be counted twice at
that one boundary. Importing up to the day before the first handed-over day, once it is a week old, avoids it.

## Storage

One SQLite Durable Object, `MoneyState` (instance `money-v1`):

| Table | Holds |
| --- | --- |
| `transactions` | A row a transaction: day, merchant, integer cents (positive leaves the account), kind, category and its parent, account, pending, excluded. Key `feed:<source key>` or `import:<day>:<index>` |
| `net_worth` | Assets and debts in cents, by day |
| `requests` | Import request IDs answered again for a day (AIP-155); in no backup |
| `meta` | Schema version, the ranges of days given, the time of the last hand-over that reached now, the last refusal |

Account and merchant names are kept because the flow chart names where savings went. Account numbers are not part of the
contract.

## Limits

`worker/src/limits.ts` has every bound: 93 days and 500 rows a hand-over, 367 days and 2,000 rows an import (1 MiB),
2,000 rows a page of `SearchTransactions`, 3,661 days of net worth. A year is a few thousand rows, so a page load
is two or three requests and a few thousand rows read; a daily hand-over writes a few hundred rows. The object's Alarm
runs only the backup's steps ([backup](backup.md)).

## State for Home

The `Ops` entrypoint answers ops-v1 with its signals and no number about money; its only counters are the backup's times:

| Signal | Severity | Means |
| --- | --- | --- |
| `access_not_configured` | critical | The Access issuer, audience or owner is missing: nobody can open the page |
| `maintenance_mode` | critical | A restore is unfinished: hand-overs and the page wait for it |
| `ledger_stale` | warning | The last accepted hand-over that reached the current days is over 50 hours old: two daily runs were missed or refused. Silent before the first one |
| `backup_stale`, `backup_failed`, `second_copy_failed`, `second_copy_missing`, `second_copy_stale` | as in every app | The [backup](backup.md) and its second copy |

A filled gap or an import does not count as a daily hand-over.

## Page

The page is not built yet; the address answers a line of text behind Access. It will compute the three views in the
browser from `SearchTransactions` and `QueryNetWorth`, so the Worker stays a store with checks.

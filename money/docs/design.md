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
  Programs["The owner's programs"] -->|MoneyUiApi binding of the app api| Money
```

The assistant pushes; the app never asks. Personal MCP passes a call to the `LedgerFeed` entrypoint
([money.feed.v1](../../proto/money/feed/v1/ledger_feed.proto)), which has no public route, takes only the
`personal-mcp` source and gives nothing back but counts and the newest missing days.

- **A call replaces a range of days.** `ReplaceLedgerDays` brings every transaction of the range (up to 93 days, 500
  rows). What those days held before goes away in the same transaction. A repeated call is harmless, and a transaction
  whose identifier, day, amount or category changed at the source leaves nothing behind.
- **The totals must agree.** The call carries the source's own count, income and spending, which the assistant reads
  from a different call than the rows. The app adds the rows up and refuses everything on a difference: a row the
  assistant dropped, repeated or mistyped shows up here. The source leaves excluded categories out of some totals, and
  spending without a category out of its spending, so the rows may agree with or without them, but both totals under one
  reading.
- **A sudden drop is refused.** Days that held 20 transactions or more and would keep fewer than half (`too_few`) are
  left as they are, whatever the totals say: an empty answer from the source agrees with itself.
- **Gaps fill themselves.** An accepted call answers the newest range of missing days before it, which the next daily
  run hands over too.
- **Net worth** comes by day as assets and debts (`ReplaceNetWorthDays`). Days need not be complete: month ends are
  enough for the past. The source has no total to check these by, so the answer counts the days that held another value
  before (`changed_day_count`). The daily run gives the last two weeks again and again: many changed days mean a value
  copied wrongly, and the assistant reads them once more.
- **Daily account balances** come by day per `(account, account_ending, kind)` (`ReplaceAccountBalances` from Personal
  MCP, or the owner-only `ledger-balances` v1 UTF-8 JSON file import through `StageBalanceImport` →
  `PreviewBalanceImport` → `CommitBalanceImport`): account name (empty string allowed), optional last digits, account
  kind (including `loan` liability, where positive balances mean debt without sign flipping) and integer-cent balance.
  Missing days may be omitted. Raw transactions stay immutable and `totalsProblem` stays strictly on raw rows; daily
  account balances are what the browser's [income rules](#income-rules) read where the ledger has no row for a deposit;
  `credit` and `loan` stay liabilities there.
- **Daily account holdings** come by day per `(account, account_ending, security)` (`ReplaceAccountHoldings` from
  Personal MCP, read via paginated `QueryAccountHoldings`, `security` up to 120 characters for tickerless fund names):
  exact fixed-point integer micros (`10^-6` scale) for share/unit count and unit price, zero float drift. Because the
  finance app only exposes current share counts rather than daily holding history, daily runs submit single-day
  snapshots (`start_day = end_day = today`). Ingestion rejects multi-day ranges that carry only a single day or would
  drop previously stored days (`range_would_drop_days`), empty `account_ending` when an account name has a known
  ending (`ambiguous_account`), positive share/unit counts with zero unit price (`unpriced_holding`; Personal MCP can
  derive unit price from optional total position `value` before sending), and 100× unit-count anomalies
  (`unit_count_anomaly`, such as short-term Treasury bill face-value vs 100-unit quotes). Such a day is refused whole
  like any other, and the assistant hands it over once more without that one security: it never changes a unit count, and
  one odd bill does not keep the other accounts' holdings out. A row with 0 units is allowed: it carries only the price
  of that day, which is how the past got prices once ([history](#history)). What the browser makes of holdings is under
  [income rules](#income-rules).

A refusal is an Error with a code and nothing else; the app keeps the last code and its time for each of the four calls
until the next accepted one of the same kind, and the page shows the newest.

## Who reads

The ledger is read, and the export file imported, in two ways: by the owner's page behind Access, and by the programs the
owner gave a key for this app ([api](../../api/README.md)), each with the methods of its key. The entrypoint `MoneyUiApi`
([`programs/BUILD.bazel`](../programs/BUILD.bazel)) has no address; `personal = true` in `app.toml` says that what it
answers is the owner's own data.

## History

The daily hand-over covers recent days. Older ones come from two owner-only browser imports inside the «导入历史»
dialog:

- **Transaction CSV (`ImportLedger`)**: the finance app's export file, read in the browser and sent a year at a time;
  each import replaces its days whole, like a hand-over. An export has no identifiers, so a transaction the bank later
  moves from an imported day into a handed-over day can be counted twice at that one boundary. Importing up to the day
  before the first handed-over day, once it is a week old, avoids it.
- **Daily account balances JSON (`StageBalanceImport` → `PreviewBalanceImport` → `CommitBalanceImport`)**: a
  `ledger-balances` v1 UTF-8 JSON file (up to 100,000 rows). The browser validates every row upfront, uploads bounded
  chunks into temporary staging tables without touching live balances, shows the server-computed per-account table and
  exact added/changed/deleted counts, and atomically replaces `[start_day, end_day]` in one SQLite transaction only
  after explicit confirmation (never touching outside days, `transactions`, or `net_worth`). The preview returns the
  current balances `etag`. In the same transaction as confirmation, after replaying a successful request ID, a missing
  or changed version returns `BALANCE_IMPORT_STALE` (409). Refresh the preview of the same session and confirm again.
  Every balance import or hand-over advances the shared `meta.balances_rev`, even for days outside the preview.
  The browser may therefore need one extra preview, without uploading the file again.

The finance app has no past holdings, only past balances and past prices. For the two years before the daily holdings
began, the ledger was given once, through the same `ReplaceAccountHoldings`: the prices of a broad index fund as rows
with 0 units (the yardstick of the 401(k) rule below), and the stock plan's shares worked out as balance ÷ price, one
row a level. A security's price is used whoever holds it, so the daily holdings carry the yardstick on.

## Storage

One SQLite Durable Object, `MoneyState` (instance `money-v1`):

| Table | Holds |
| --- | --- |
| `transactions` | A row a transaction: day, merchant, integer cents (positive leaves the account), kind, category and its parent, account and its last digits, pending, excluded. Key `feed:<source key>` or `import:<day>:<index>` |
| `net_worth` | Assets and debts in cents, by day |
| `account_balances` | Daily balance in cents per `(day, account, account_ending, kind)` with its `AccountKind`; included in every backup and restore (v3 backups with 3-column key restore cleanly) |
| `account_holdings` | Daily security holdings per `(day, account, account_ending, security)` storing share/unit count and unit price in 64-bit integer `10^-6` fixed-point micros; included in every backup and restore (`SCHEMA_VERSION = 5`; v1–v4 backups without this table restore cleanly) |
| `balance_import_sessions`, `balance_import_staging` | Temporary staged daily balance imports (auto-pruned after 2 hours, capped at 8 sessions); in no backup |
| `requests` | Import request IDs answered again for a day (AIP-155); in no backup |
| `meta` | Schema version, the ranges of days given, the time of the last hand-over that reached now, the time rows, balances or holdings were last replaced (an open page reads all of them again after it), the last refusal of each kind |

Account and merchant names are kept because the flow chart names where savings went. Of an account number the contract
takes at most eight characters, meant for the last four, because several accounts can have one name. Digits at the end
of a name go to their own column (`withAccount` in `ledger.ts`), and the page shows them only to tell two accounts apart.

## Limits

`worker/src/limits.ts` has every bound but the 500 rows a hand-over, which the contract states: 93 days a hand-over,
367 days and 2,000 rows a transaction import (1 MiB), 2,000 rows a page of `SearchTransactions`, 4,000 rows a page of
`QueryAccountBalances` or `QueryAccountHoldings`, 3,661 days of net worth, daily account balances or daily holdings, and
up to 100,000 rows (5,000 per staging chunk) per staged daily balance import. A year is a few thousand rows, so a page
load is a few paginated requests; a daily hand-over writes a few hundred rows. The object's Alarm runs only the backup's
steps ([backup](backup.md)).

## State for Home

The `Ops` entrypoint answers ops-v1 with its signals and no number about money; its only counters are the backup's times:

| Signal | The owner misses something | Means |
| --- | --- | --- |
| `access_not_configured` | now | A login setting is missing or malformed, or the local-only dev bypass is on; the metrics name which, such as `access_owner`: nobody can open the page |
| `maintenance_mode` | now | A restore is unfinished: hand-overs and the page wait for it. With `store_not_empty`: an older backup came after the first new rows ([backup](backup.md#restore)) |
| `ledger_stale` | now | The last accepted hand-over that reached the current days is over 50 hours old: two daily runs were missed or refused. `last_failure_ms` is when the last one was refused, or when the first one that did not come was due. Silent before the first one |
| `account_balance_stale` | later | One or more historically active accounts with non-zero balances have had strictly identical balances for at least 20 calendar days (likely an expired bank connection). Metrics carry only `stale_accounts` (count) and `oldest_stale_days`; account names appear only on the Money page |
| `backup_stale`, `backup_failed`, `second_copy_failed`, `second_copy_missing`, `second_copy_stale` | as in every app | The [backup](backup.md) and its second copy |

A filled gap or an import does not count as a daily hand-over.

## Income rules

`web/src/model/rules/` runs over the raw rows, balances and holdings each time the page opens, so a better rule corrects
the whole past. The first lines of each file state its rule; `index.ts` has the order. What they have in common:

- **A price move is never income.** What an account gained counts only as far as prices cannot explain it.
- **Exact before estimated.** Rows of the ledger come first, then holdings (`(new units - old units) * that day's
  price`), then balances. What comes from balances is marked 「估算」.
- **Unknown is said, not guessed.** An unexplained large row or jump is 「待查」 and in no total. Company stock and
  retirement read 「没有数据」 instead of $0 for months before the ledger's first balance of such an account.

| Income | Counted from | Never counted |
| --- | --- | --- |
| Salary | The bank's payroll rows: take-home pay. The finance app has no pre-tax figure | |
| Company stock | The plan's new shares at that day's price (`holdings.ts`), or its balance rising out of nothing or by a step no price makes (`equity-income.ts`). Before the ledger knows a plan, and for shares sold as they vest: what its broker sent to the bank after the sale | A sale of shares that were counted when they vested; a rise of the share price |
| Interest | Rows named so; a CD's payout beyond its principal (`cd-maturity.ts`); a Treasury account's steady growth less transfers and its own interest rows, a row a month (`treasury-interest.ts`). Notes and bonds move with the market and are no such account | The principal of a CD that matured, on the day it arrives too; interest a second time because a CD's payout holds it |
| 401(k), listed apart | The account's own rows, else around each payday the lasting step of the balance with the price moves of the best-fitting security taken off (`market.ts`, `retirement.ts`). A regular deposit must repeat, and a lump must be far beyond what prices do. Its units are never counted: reinvested dividends and exchanges change them too | Market growth; more in a year than the law lets in; money that left another of the owner's accounts |
| Roth IRA, listed apart | The transfer to it, from the bank or through a brokerage; not from another retirement account | It is the owner's own money, so the total of what was earned leaves it out |
| Health account | Its "Employee/Employer Contribution" rows, under other income | The fund bought with it the same day |

Transfers are found from both sides where the ledger has both (`sides.ts`), else from the balance that changed by the
same amount in an account without a row (`balance-transfers.ts`). A name both sides share outweighs a nearer day, and a
transfer that names another account is never put into this one.

What the rules need of the holdings: a stock plan's shares are compared from one row to the next, at most 14 days
apart, so a plan without a row for longer falls back to its balance. When sold shares disappear, the sale uses the
same security's price that day from any account, including a price-only row. A prior close is not a sale-day quote.
Cash can settle a sale that day or over the next seven days. With a quote, proceeds may differ by up to 10% above
the closing value. Once receipts cover the closing value, no allowance carries over to a later deposit. Without a
quote, receipts settle the sale at 85% of the previous value. If a deposit exceeds the remaining allowance (initially
150% of the previous value), its full amount goes to 待查 and stays out of income. New shares still count
independently, even when cash arrives the same day. A row with 0 units only carries a price. The daily price of a
broad fund is what the 401(k) steps are measured against. The finance app gives today's units but daily
prices of the past, so the plan's shares of days before the first hand-over were worked out once, from its balance
divided by the price. The income of those days is not marked 「估算」, although it rests on that division.

## Page

`web/` is a React page on the shared kits; its charts are drawn with [ui-charts](../../packages/ui-charts/README.md) and
the app's own five in `web/src/charts`. The Worker stays a store with checks: every sum and deterministic classification
rule runs in the browser, in `web/src/model` (`web/src/model/rules/`), from the rows of `SearchTransactions`, the days
of `QueryNetWorth`, the daily account balances of `QueryAccountBalances`, and the daily holdings of
`QueryAccountHoldings`. Changing any rule recomputes all loaded history without altering stored raw rows; derived
figures carry an explicit 「估算」 label, and large unrecognized transactions or unexplained single-day balance jumps are
isolated under 「待查」 (excluded from both income and spending totals). Rows, balances and holdings are read together, and
no sum is shown before all three are there: without the balances the sums would be wrong, not just incomplete. The page
reads twenty-four months at a time: the twelve on the month strip and the twelve before them to compare with. It opens
from the device ([offline-shell](../../packages/offline-shell/README.md)), but nothing the ledger answers is kept there.
It is light only.

The main board presents the flow chart and three clean panels so income, transfers, and market changes never mix:

- **挣到的钱** (`EarnedPanel`): net take-home payroll (explicitly tagged 「到手」; pre-tax salary is never fabricated),
  equity vesting, interest and dividends (including balance-derived Treasury/bond interest tagged 「估算」), other cash
  income, and **退休存入** listed separately in its own block (tagged 「单列」) with every derived number marked 「估算」.
- **转来转去的钱** (`TransfersPanel`): internal cross-account moves (brokerage, bank, CD maturity principal, and
  same-security cross-account transfers) shown for visibility and counted in neither income nor spending.
- **账面涨跌** (`MarketPanel`, placed right beside **净资产** `WorthPanel`): market valuation change, explicitly tagged
  「不算收入」 and never counted as income. It is what remains of the change in net worth after the savings, so it is
  「估算」 whenever the income is. Loan payments, purchases the finance app leaves out of its totals and money that went
  to an account nobody connected are in it too, and the panel says so.

One line of facts tops the page, followed by the flow, the earned/transfers row, the months and why-more-or-less charts,
and the net worth + market change row. The rest is a click away, in one window at a time, its chart first. The line of
facts ends with how the ledger itself stands, one sentence that names the first thing that is wrong; a click on it shows
the five steps from the hand-over to the backup, and the payments without a category. Those are a warning only from 5%
of the newest month's spending on, so that a few old ones do not hide how today's hand-over went.

One choice of months drives everything: a click or a drag on the strip, a preset, or the months played one by one, until
other months are chosen or a window is opened. Names and averages count only the months the ledger has.

Choosing months or an explicit comparison replaces the current address. A link such as
`#2026-08/2026-08?compare=before` opens August compared with July. `compare=year` chooses the same months a year
earlier. A month link without a comparison keeps the usual automatic choice.

The shared dialog adds one history entry at the same address. Back closes it. Forward and reload can restore
an aggregate from that entry (spending, savings, one-off changes or a month of net worth). Named details stay in
memory only. The address and the history entry never record names, amounts or positions in a list.

- **Flow.** Income, what came in, where it was spent or saved, and the parts of that. Both sides are equal by
  construction: what no transfer explains stayed in the everyday account, or came out of it. The source mostly shows one
  side of a transfer, so its destination is the account its other side names when the ledger has it (the same amount
  within five days), and otherwise what its own name says (`model/savings.ts`). A card payment is no saving, and neither
  is pay that only passes through an account: an account that pays cards, or often pays for things, is an everyday one,
  and what moves between everyday accounts and cards cancels out. A savings account counts by its net change, with its
  interest and fees. Money taken out of one account and put into another runs past what came in, straight to the
  savings, so what came in is the income and what goes on from it is the number the page says was saved; only what was
  spent beyond the income comes in from the owner's own accounts. A refund is taken off its category, and a category
  that got back more than it cost comes in on the left. By account, a refund on another card than the purchase is taken
  off the account that paid most of that category, so an account's own window, which counts what the account itself got
  back, may say another number than its ribbon. The chart has one height, so it names the fourteen largest parts, five
  places savings went to and six accounts; the others share one ribbon each, and nothing is left out of the sums.
- **Why more or less.** The same months a year before, or the months right before; while the last month is running, the
  other stretch stops at the same day. A payment of $400 or more whose merchant does not come month after month stands
  apart as a one-off, and so does its refund. The rest is split by category, and a category into how often and how much
  each time: the change in the number of payments at the average of both prices, and the remainder, which is the price.
  A ledger that does not reach back a year is compared with the months before; one with nothing to compare shows where
  most of the money went.
- **Net worth.** Each month's change less what was saved (income less spending) is the rest. That is mostly the market.
  Loan payments, purchases the finance app leaves out of its totals and money sent to an account nobody connected are
  in it too. Stock that vested and 401(k) deposits are income, so they are in the rest only where the ledger has
  neither balances nor holdings of the account. A month of which the ledger lacks a day has no split, and without any
  net worth the chart is left out. A bank that does not answer the finance app for a day takes its account out of the
  net worth until the next one. No month ends on such a day: values that leave their level by 3% or more and are back
  on it within three days are passed over (`steady` in `model/worth.ts`). Paydays and bills are taken off first, so
  they are never such a jump. The newest days can't be judged yet.

The categories the finance app leaves out of its own totals are left out here and counted among the ledger's steps.
Spending without a category is not one of them: the finance app's total passes over it, but it was spent, so it counts
here under a name of its own, and the ledger's steps list it. Categories keep their colour and their place whatever is
chosen; green always means saved.

The import reads the finance app's export (CSV) in the browser and sends only the fields the ledger keeps, never a
note and at most the last four digits of an account, a part of the days at a time. By default it fills only the days the
ledger lacks.

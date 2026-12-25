# money: agent notes

The root [`AGENTS.md`](../AGENTS.md) applies here too. Design: [`docs/design.md`](docs/design.md). Rules of this app:

- **It never fetches.** The assistant pushes the ledger through Personal MCP into the `LedgerFeed` entrypoint. Add no
  outbound request, no finance provider's credential and no cron; the object's Alarm runs only the backup.
- **Only what the finance app lacks.** The three views in the [README](README.md) are the scope. Lists, budgets, spending
  pace, fixed charges, a net worth curve and yearly reviews already exist in the owner's finance app: don't build them.
- **The hand-over is for the ledger only**: transactions, net worth, daily account balances (asset kinds plus `credit`
  and `loan` liability kinds, where positive balances mean debt without flipping sign), and daily account holdings
  (fixed-point integer micros for share/unit count and unit price). No other kind of data, no generic "push anything"
  call. Raw transactions are stored unchanged and `totalsProblem` always checks the raw rows; classification runs as
  pure functions in `web/src/model/rules/` and never treats `loan` or `credit` as assets or savings, never counts market
  valuation changes as income, guards against 100× Treasury bill share-count anomalies, and pairs same-security
  cross-account brokerage transfers as transfers rather than income. A new pattern becomes a rule there with a test, never
  a correction of stored rows; [`docs/design.md`](docs/design.md) "Income rules" lists what is counted from what.
- **A range is replaced whole or not at all.** The app adds the rows up itself and refuses a call whose totals differ
  from the source's (`worker/src/ledger.ts`), so a repeated call changes nothing and needs no matching of duplicates.
  Never accept part of a call, and never turn a refusal into a warning. Daily account balance file imports stage into
  ephemeral staging tables (`balance_import_sessions`, `balance_import_staging`, excluded from backups), preview exact
  diffs before any live write, and replace `[start_day, end_day]` atomically in one `transactionSync`.
- **`LedgerFeed` only writes.** It answers counts and missing days, never a transaction, and takes calls only from the
  `personal-mcp` binding (`props.source`). Reading is the owner API: behind Access for the page, and through `MoneyUiApi`
  for the programs the owner gave a key ([api](../api/README.md)).
- **Private data.** Amounts, merchants, accounts and categories never go into a log line, an error, the Ops status, a
  test, a fixture, a mock, a commit or this repository's documents. Tests use invented names and round numbers. Home
  sees states and the backup's times, never a number about money.
- **Amounts are integer cents** (positive when money leaves an account), and holding share counts/prices are integer
  micros (`10^-6` scale). Never a float in a contract or a table.
- **The API is `money.ui.v1`** and the hand-over `money.feed.v1`: change `proto/money/` first and run its lint, API lint
  and breaking checks.
- **Backup** ([`docs/backup.md`](docs/backup.md)): `worker/src/backup.ts` only sets up the shared packages. A new table is
  in every backup by itself and needs a primary key; a change of a table raises `SCHEMA_VERSION`. A lost ledger
  restores itself, and until it has, nothing else is answered; a hand-over must never be the first row of a ledger that
  still waits for its copy (`expecting` in `state.ts`).
- **Deployed by Deploy only**, through `deploy/deploy-vars.mjs`; no `--remote` commands and no paid product.
- Run `bazel test //money:check`. A change to a table also changes [`docs/design.md`](docs/design.md) "Storage".

# Accounts of one name apart, and a check for the net worth hand-over

Branch: claude/project-thread-ig4n4z
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The first real hand-over showed four things the synthetic data did not have. This change answers them:

- Several accounts share one name. `LedgerTransaction.account_ending` (Personal MCP: `account_mask`) and
  `Transaction.account_ending` carry the last digits; the page adds them to a name only when two accounts have it.
- A name can end with the digits itself. `withAccount` takes them off, for the hand-over and for the import.
- The net worth has no total to check a copying slip by. `ReplaceNetWorthDaysResponse.changed_day_count` counts the days
  that held another value, and the tool's description says when to read them again.
- On some days a bank did not answer the finance app, and the net worth jumped and came back. `steady` in
  `money/web/src/model/worth.ts` keeps a month from ending there.

`MoneyState` goes to schema 2 (one new column, empty for the rows it holds). A backup of schema 1 still restores.

## After release

Deploy already releases `money` before `personal-mcp`, whose tool sends the new field. Rows given before have no
last digits until their days are given again. What is left is in `handoff/money-ledger-checks.md`.

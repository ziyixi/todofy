# Money app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: money, personal-mcp, storage
Check: owner: check one natural daily hand-over on the page

## Remaining

1. Two real hand-overs were accepted on 2026-12-22 and their totals agreed, the second with the accounts' last digits. The
   assistant's daily cash check has the step that calls the two tools; see one natural daily run do it.
2. The owner imports the finance app's export once, so that a year can be compared with the one before.

The app is released and its storage namespace is recorded (`money-state` in `config/resources.toml`).

## After release

- A synthetic hand-over in the runtime tests is not evidence of a live one: check one natural daily run's days and the
  absence of `ledger_stale`.
- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days with a ledger, and
  the app in Storage's next monthly drill.

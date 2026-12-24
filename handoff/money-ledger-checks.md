# Money app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: money, personal-mcp, storage
Check: owner: check one natural daily hand-over on the page

## Remaining

Two real hand-overs were accepted on 2026-12-22 and their totals agreed, the second with the accounts' last digits. The
assistant's daily cash check has the step that calls the two tools; see one natural daily run do it, its days on the page
and no `ledger_stale`. A synthetic hand-over in the runtime tests is not evidence of a live one.

The app is released and its storage namespace is recorded (`money-state` in `config/resources.toml`). The history from
2025-01-01 on came through the same two tools on 2026-12-24: every row on the page was compared with the source, and no
day is missing.

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days with a ledger, and
  the app in Storage's next monthly drill.

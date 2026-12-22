# Money app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: money, personal-mcp, storage
Check: owner: check one natural daily hand-over on the page

## Remaining

1. The first real hand-over was accepted on 2026-12-22 and its totals agreed. It showed accounts of one name merged on
   the page. Once the release that keeps their last digits is live, hand the last two weeks over once more and see the
   accounts apart. Only then does the assistant's daily finance check get the step that calls the two tools.
The app is released and its storage namespace is recorded (`money-state` in `config/resources.toml`).

## After release

- A synthetic hand-over in the runtime tests is not evidence of a live one: check one natural daily run's days and the
  absence of `ledger_stale`.
- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days with a ledger, and
  the app in Storage's next monthly drill.

# Money app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: money, personal-mcp, storage
Check: owner: check one natural daily hand-over on the page

## Remaining

1. After Infra auto apply creates the Access application `money`, record its identities in `config/resources.toml`, run
   `python3 tools/cloud-config/generate.py` and raise the guard in `money/deploy/deploy-vars.mjs` to `'strict'`.
2. After the first deploy, record the namespace of `MoneyState` as `money-state` in `config/resources.toml` and take
   `money` out of `FIRST_DEPLOY_PENDING` in `tools/service-catalog/inventory.py`.
3. One real hand-over with Personal MCP's `ledger_replace_days` and `ledger_replace_net_worth`, its totals compared on
   the page. Only then does the assistant's daily finance check get the step that calls them.

## After release

- A synthetic hand-over in the runtime tests is not evidence of a live one: check one natural daily run's days and the
  absence of `ledger_stale`.
- Until the first hand-over there is nothing to back up, so Home may name the app's `capability_unreported`: expected.
- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days with a ledger, and
  the app in Storage's next monthly drill.

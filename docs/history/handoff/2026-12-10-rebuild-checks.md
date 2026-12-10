# Check that a new Cloudflare account regenerates and deploys from code

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Why

- Moving to a new Cloudflare account must be a regeneration from `config/`, not a hunt for copied IDs, and a fresh
  account must be able to deploy every Worker. Both drift with every change, so they run as CI checks.

## Done

- `.github/scripts/check_regeneration.py` (`//.github/scripts:account_regeneration_test`): regenerates the staged
  repository from a synthetic account and Access team and refuses any current account, zone, resource, audience or
  workers.dev identity left outside generation. Two legacy files keep one each, for the reason in `KEPT`.
- Mail Hero's admin script reads the account from its generated `wrangler.toml` (it had the ID hardcoded).
- `tools/service-catalog/rebuild_order.py`: the deploy order on a fresh account from the Workers' bindings, callee
  first. A Worker outside the public catalog and the fewest members of each binding cycle (never a Durable Object
  host) first get a placeholder exporting the bound entrypoints. Today: one cycle (Home, Personal MCP, Tasks, Todofy,
  Watch), placeholders for Personal MCP and the private notes Worker.
- Both are cases of `//tools/service-catalog:completeness_test`.
- Pins the private account-identity check (merged): the private Workers' account, Access issuer and audiences come from the
  parent's `config/`, and its CI refuses a stale copy.

## Next

- The rebuild orchestrator deploys the placeholders, then the plan's order, then the private Workers.

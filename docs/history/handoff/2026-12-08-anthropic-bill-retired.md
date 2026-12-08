# Router stops reading the Anthropic bill

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- Why: the first live reads (#311, #314) got HTTP 404 from the Usage and Cost Analytics API. The docs say an
  individual Console organization cannot use the Admin API, and the owner chose (2026-12-08) not to convert the
  Console organization to a team one, keeping Router's own estimate only.
- Reverted #311 and #314: no `billing.ts`, no admin-key plumbing in the release action, worker-release.yml or
  deploy-vars, and no exception in the root or Router AGENTS. The open follow-up `handoff/anthropic-bill-acceptance.md`
  is closed by this archive.
- Kept: Ops reports `anthropic_estimated_month_usd` (Router's own estimate for the UTC month, the query
  `ANTHROPIC_MONTHLY_LIMIT_USD` uses) on every status, with or without a key; Home labels it; Router design
  "Anthropic estimate" and the ops-v1 implementation reference name it.
- `ANTHROPIC_ADMIN_KEY` stays declared as an optional manual secret only so the drift check stays quiet while the
  Worker still holds the dead value. The Console key is deleted, so the GitHub secret of the same name, which nothing
  reads any more, holds a dead value too. RouterEngine's stored
  `anthropic-billing` document is left as it is (a few bytes, never read).

## Evidence

- Router vitest (9 files, 215 tests, including runtime with the estimate counter), tsc and eslint pass; deploy-vars
  node tests, cloud-config generate, drift-desired and handoff checks are current; Home labels test passes.

## Left

- Optional cleanup when someone has wrangler on the owner's machine: `wrangler secret delete ANTHROPIC_ADMIN_KEY`
  (Worker model-router), then drop the declaration from model-router/app.toml and regenerate.

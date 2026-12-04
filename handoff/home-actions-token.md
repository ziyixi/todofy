# Home's GitHub token gets its own secret

Branch: claude/home-actions-token-179639852029301
Status: ready-to-merge
Updated: 2026-12-04

## Done

- Home's optional read-only `GITHUB_ACTIONS_TOKEN` (GitHub Actions on `main`, design §4.1, and the CI and
  infrastructure merges, §4.2) now comes from the GitHub environment secret `DASHBOARD_GITHUB_ACTIONS_TOKEN`, like the
  analytics token, instead of only from the `DASHBOARD_WORKER_SECRETS` map, which nobody can read back to extend.
  `deploy/deploy-vars.mjs` sends it when set (checked against the Worker's own token pattern) and sends nothing when
  unset or empty, so the map's value or an earlier upload stays. The release action and `worker-release.yml` pass it.
- `dashboard/app.toml` lists it under `personal_secrets` (still optional), so `drift-desired.json` names it a deploy
  binding; the secret manifest is unchanged.
- Tests: `dashboard/deploy` node tests, `.github/scripts` workflow and config tests, `tools/cloud-config` and
  `tools/cloud-bootstrap` tests, `drift_desired.py --check`, the cloud config generator check and the docs audit.

## Remaining

The owner creates the fine-grained token (this repository only, Actions read) and stores it as
`DASHBOARD_GITHUB_ACTIONS_TOKEN` in the production environment; the next Home release uploads it. Then the brief's
`infra_changes` should read `ok` within a few ticks.

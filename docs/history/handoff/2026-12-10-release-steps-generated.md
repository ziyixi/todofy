# Generate the release recipe's call of each unit's own release action

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Why

- The shared Worker release recipe (`worker-release.yml`) listed every release unit's step by hand, with each
  action input wired to a secret, and the deployment URL as a hand list of step outputs: a new app edited the recipe.

## Done

- `tools/service-catalog/ci_jobs.py` writes regions `release-steps` and `release-url` of `worker-release.yml` from
  the release units and each unit's `.github/actions/release-<unit>/action.yml`: an input gets the GitHub secret of
  its name in upper snake case; `required`, `cf-api-token` and `<name>-file` inputs are the three fixed rules. Same
  steps as before, now in release-unit order.
- Personal MCP's action takes the owner identity as `dashboard-access-owner(-aliases)`, the names of the secrets it
  always read, so no unit needs an exception.
- Tests: the input rules, every published unit gets a step, an action without `required` or with other input names
  is refused.

## Release

- A recipe change: the canary releases and the other recipe users run the check-only preflight. Personal MCP's
  action changed too, so it releases (same Worker content). No other Worker's deploy content changes.

# deploy-state

The observed production state of this repository, written only by the Deploy state workflow
(`.github/workflows/deploy-state.yml`, `tools/deploy-state/` on `main`). Desired state is `main`; this branch says what
runs. Each commit is one change of what runs; nothing else writes here and nothing is built from here.

- `releases.json`: each release unit's running source commit and when it was verified, from the release receipts.
- `checks.json`: main's newest finished CI with each release unit's deploy job in it, a newer CI run still running,
  and the newest reconcile (infrastructure drift), Infra apply and Infra auto apply runs.
- `variables.json`: each Actions variable's live value (a SHA-256 for keys) and whether it matches
  `config/github-variables.toml`.

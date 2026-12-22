# deploy-state

Production state of this repository, written only by two workflows (`tools/deploy-state/` on `main`): what runs, by
Deploy state (`.github/workflows/deploy-state.yml`), and what should run, by Deploy (`.github/workflows/deploy.yml`).
The hand-written desired state is `main` (`config/deploy.toml` names who releases and the holds). Each commit is one
change of either side; nothing else writes here and nothing is built from here.

- `desired.json` (Deploy): the commit each release unit should run, folded from main's green CI runs and the holds,
  and per unit whether production runs it (`converged`, `due`, `held`, `unknown`, `untracked`).
- `rollout.json` (Deploy): the newest VPS release of each VPS unit that Deploy authorized, signed with the deploy
  credential; the VPS release daemon reads it and releases what it has not released yet.
- `releases.json`: each release unit's running source commit and when it was verified, from the release receipts;
  for `private`, the parent commit the private lane last settled.
- `history.json`: the releases of the last two weeks by the `main` commit they were built from: when it was merged and
  checked, and when each unit went live.
- `checks.json`: main's newest finished CI with each release unit's deploy job in it, a newer CI run still running,
  and the newest reconcile (infrastructure drift), Infra apply and Infra auto apply runs.
- `variables.json`: each Actions variable's live value (a SHA-256 for keys) and whether it matches
  `config/github-variables.toml`.

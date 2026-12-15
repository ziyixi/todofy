# Accept Deploy releasing the controlled Workers and Home

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: ci, deploy-state
Check: actions: deploy.yml since=2026-12-16 branch=main event=workflow_run min=3

## Done

`docs/history/handoff/2026-12-15-deploy-controller-on.md`: `config/deploy.toml` says `controller = "on"`; the Deploy
workflow releases every controlled Worker and Home that lags `desired.json`, CI keeps the VPS chain, the Workers it waits
on and the website, and green CI dispatches on `main` are followed.

## Remaining

- After a green CI run on `main` that changes a controlled unit, the Deploy run after it logs `DEPLOY_RELEASE <unit>`,
  the unit's job releases it, and the next record shows it `converged` (`due=0` in `DEPLOY_DESIRED`). A failing release
  fails the Deploy run and stays `due` for the next one. The probe archives this file after three successful Deploy
  runs on `main` that followed a CI run.
- Next steps (each its own branch): Home's 发布 tab reads `desired.json`'s convergence; the VPS pulls the same desired
  state (and `ui`, Fleet, Model Router and the Newsletter console move with the VPS chain); the private repository's own
  ledger branch.

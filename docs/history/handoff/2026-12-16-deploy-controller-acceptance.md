# Accept Deploy releasing every unit

Branch: none
Status: merged
Archived: 2026-12-16
Area: ci, deploy-state
Check: actions: deploy.yml since=2026-12-16 branch=main event=workflow_run min=3

## Done

`docs/history/handoff/2026-12-15-deploy-controller-on.md`: `config/deploy.toml` says `controller = "on"`; the Deploy
workflow releases every unit that lags `desired.json` and green CI dispatches on `main` are followed.
`docs/history/handoff/2026-12-15-deploy-releases-everything.md`: CI releases nothing; Deploy also releases `ui`, Fleet,
Model Router, the Newsletter console, the website and the VPS services, the latter from image digests it pins and
checks. `docs/history/handoff/2026-12-15-vps-pull-rollout.md`: Deploy signs each VPS release onto `rollout.json` and the
daemon pulls it from there. `docs/history/handoff/2026-12-15-releases-desired-view.md`: Home's 发布 tab judges each unit
against `desired.json`.

## Remaining

- After a green CI run on `main` that changes a controlled unit, the Deploy run after it logs `DEPLOY_RELEASE <unit>`,
  the unit's job releases it, and the next record shows it `converged` (`due=0` in `DEPLOY_DESIRED`). A failing release
  fails the Deploy run and stays `due` for the next one. A VPS unit's entry in `desired.json` carries `images`
  (`ghcr.io/ziyixi/todofy-<service>@sha256:…`); its release job (`VPS deploy`, `Codex gateway deploy`, `KV store
  deploy`) rolls them out and the daemon's receipt reaches the desired commit. Before it, `Authorize the VPS releases`
  logs `ROLLOUT_AUTHORIZED <unit>` and the unit's ledger job `ROLLOUT_PUBLISHED`; `rollout.json` on `deploy-state` then
  holds that release. Once the platform release runs the pulling daemon, a release Deploy could not reach still lands
  by itself within `[rollout] poll_seconds` plus the raw file's cache time. The probe archives this file after three
  successful Deploy runs on `main` that followed a CI run.
- Next steps (each its own branch): the private repository's own ledger branch; drop the unused CI resume options.

## Auto-archived

- 2026-12-16: probe satisfied (deploy.yml succeeded on 2026-12-16 (4 run(s) >= 3)).

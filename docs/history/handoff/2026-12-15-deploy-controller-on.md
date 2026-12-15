# Deploy releases the controlled Workers and Home from the desired state

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: ci, deploy-state

## Goal

Step 1 of the release controller (the shadow record merged before this branch, archived as
`docs/history/handoff/2026-12-15-deploy-controller.md`): `config/deploy.toml` says `controller = "on"`, and the Deploy
workflow releases every controlled unit that lags, from `desired.json`, instead of CI. CI keeps testing, building the
archives and releasing the VPS chain with the Workers it waits on (`ui`, Fleet, Model Router, Newsletter console) and
the website. Steps 2 (the VPS pulls the same desired state) and 3 (the private repository's own ledger) follow.

## Done on this branch

- `tools/deploy-state/desired.py`: `controller` `on`/`shadow`; `RELEASED_BY_CI` and `controlled()`; holds only on
  controlled units other than Home (`DEPLOY_HOLD_UNIT_UNCONTROLLED`), no rollback `source` while on
  (`DEPLOY_HOLD_ROLLBACK_UNSUPPORTED`); `release_plan` writes `<unit>_deploy/_source/_run` and `dashboard_gitlink`
  (`--github-output`), finding each archive by name (`worker-<unit>-<tree of the desired commit>`, a main run first);
  green CI dispatches on main are followed (`dispatch` cursor, `after`): the Workers a dispatch built are due until a
  release verified after it, so `app=both`/`all` after a variable change still redeploys.
- `tools/service-catalog/ci_jobs.py` + `catalog.py`: controlled jobs generated into `deploy.yml` (regions
  `controlled-outputs`, `controlled-deploys`, `home-deploy`), forward only with `require_ci_success`; `split` refuses a CI
  unit waiting for a controlled one. `ci.yml` lost those jobs and Home's.
- `.github/workflows/deploy.yml`: the record job's outputs and the Home pending step (`private_source.py pending`, fails
  closed); `deploy-state.yml` also runs after Deploy.
- Tests updated for the split (worker release, wrangler configs, release probes, private lane/release, bazel CI,
  catalog, metrics name contract); docs: `docs/ci-cd.md`, `docs/service-catalog.md`, `docs/rebuild.md`,
  `tools/deploy-state/README.md`, `AGENTS.md`.

## Known limits (interim)

- A CI run whose own releases fail (the VPS chain) is not green, so Deploy releases nothing from it until a later run is.
- Home's 发布 tab still reads CI's deploy jobs (`checks.json`): controlled units show converging only from receipts until
  the tab reads `desired.json`'s convergence. `tools/bazel/ci/metrics.py` reads CI runs only, so Deploy's releases are
  not counted.
- An archive older than 7 days (`DEPLOY_ARTIFACT_MISSING`) waits for the unit's next change or a CI dispatch.
- Rollback holds need a pinned (non-forward) release mode.

## Remaining (carried by handoff/deploy-controller-acceptance.md)

- Merge (tell the owner one line first). Then check the first Deploy run on `main` after a green CI: `DEPLOY_RELEASE`
  lines for the due units, their jobs green, and the next record `due=0`; a CI dispatch (`app=<unit>`) followed by
  `DEPLOY_DESIRED_DISPATCH` and a release.
- Next: the 发布 tab reads `desired.json` (desired vs observed); then step 2 (VPS pull, moving `ui`/Fleet/Model
  Router/Newsletter console with the VPS chain) and step 3 (private ledger branch).

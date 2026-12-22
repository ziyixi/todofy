# One release program for every Worker

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Each app had its own composite action `release-<app>` that named its secrets, probes and hostnames by hand (17 actions,
about 1,500 lines, over two shared ones). A new app needed one, and a step could differ from its neighbours unnoticed.

## Done

- **One program:** `tools/cloud-release/release.py` (`plan`, `secrets`, `deploy`, `check`) releases every app;
  `release_unit.py` reads what differs from the app's `wrangler.toml`, its deploy wrapper and the optional
  `[workers.release]` of `app.toml` (`access_paths`, `remove_hosts`, `take_hosts`). An app's own check is
  `deploy/check.sh` or `check.mjs`. `worker-release.yml` keeps three steps that name an app: Home's registration, Model
  Router's owner connections, the trace store's destination.
- **Secrets:** `catalog.py` generates which GitHub secrets a job passes and the recipe hands on, from the wrappers' own
  `// deploy-vars-inputs secrets:` lines. Only the step that writes the secrets files sees them; each wrapper gets the
  ones it names, and no check gets any.
- **Deleted:** the 17 `release-*` actions, `worker-prepare`, `worker-deploy`, `tools/deploy-probes/production.sh`,
  `ci_jobs.standard_action` and the `note` command of `worker_rollback.py` (the program calls the function).

## What changed for a release

- Every Worker of an app has its dry run and hostname guard before the first one changes. Todofy's gateway used to be
  checked after its core was already live.
- Home reads its build and its migrations back as every other app does.
- Only the Worker's packages are installed (`filters`), not the web UI's: the built files come from the checked archive.
- Home's retired secrets are no longer deleted by a step of its release; the change before this one removed them.

## Evidence

- Before the actions were deleted, both ways ran for all 17 apps with a stand-in for each program: the same commands,
  directories, credentials and rollback notes, except for the points above.
- `test_release_steps.py` holds that for every app from its files; `test_release_unit.py` holds the reading.
- For all 17 apps a clean checkout with only the packages `plan` names ran the real `wrangler deploy --dry-run` through
  the app's wrapper on its built bundle.

## Merging

The commit that lands on `main` needs the trailer `Release-All: true`: the canary has no D1 migration, no second Worker
and no check of its own.

## After release

- Deploy releases all 17 Workers, and `Personal cloud reconcile` finds no drift.

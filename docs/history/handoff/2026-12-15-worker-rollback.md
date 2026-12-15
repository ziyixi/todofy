# Workers go back, and the release waits, when a check after the release fails

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: cloud-release, ci, deploy-state, dashboard

## Goal

Green CI does not prove a release works in production. Every Worker release already checks the live Worker after its
deploy (the version and its BUILD_SHA, Access, the app's own probes, the provider identities), but a failed check left
the new version serving until a later commit fixed it, and Deploy then retried the same broken commit every hour.

## Done

- `tools/cloud-release/worker_rollback.py`: `note` (run in the Worker's directory just before its deploy) records the
  one version the Worker serves at 100% and whether the release just applied a D1 migration in
  `$RUNNER_TEMP/released-workers.tsv`; `rollback` takes the noted Workers back, the last deployed first, with
  `wrangler rollback <version> --message …`, then reads `wrangler deployments status --json` until that version serves
  100% (5, 10, 15, 30, 30 s). A migrated database, no single previous version or a refused rollback keeps that Worker
  and every Worker deployed before it on the new version (deploy order is dependency order). Wrangler's answers are
  parsed, never printed; the log gets `WORKER_PREVIOUS`, `WORKER_ROLLED_BACK`, `WORKER_ROLLBACK_SKIPPED <worker>
  reason=…`, `WORKER_ROLLBACK_FAILED <worker> reason=…` or `WORKER_ROLLBACK_NONE`.
- The `worker-deploy` action notes each Worker before its deploy (in the D1 step, after the migrations, with the
  migrated flag from wrangler's `No migrations to apply`); Todofy notes its core and gateway, the website relay its
  Worker. `worker-release.yml` ends with the rollback step (`if: failure()` and `required`), with the deploy token.
- The tool is part of the shared recipe (`//tools/cloud-release:worker_recipe`); the squash commit carries
  `Release-All: true` because the D1 step, Todofy and the relay are paths the canary does not run.
- Quarantine (`tools/deploy-state/desired.py`): a Deploy run that releases writes its id as `run` in `desired.json`;
  the next record reads that run's release jobs and keeps per unit `failures` (desired commit, count, start, run). A
  unit still due to run a commit whose release failed is `failed` until 1, 2, 4 … hours after that run started (at
  most a day, less 10 minutes for the hourly run), releases nothing, and Deploy's `Fail while a release waits after its
  failure` job fails the run, so Home's `actions_deploy_failed` reaches the ops fix runs. A newer desired commit or a
  successful release ends it. A run that releases nothing writes no `run`, so idle runs still commit nothing new.
- Home: a `failed` desired verdict shows the unit 卡住 since `failed_at` on 发布 (no proto change: `STUCK`).
- Docs: `docs/ci-cd.md` "Rollback" and the controller paragraph, `tools/cloud-release/README.md` step 7,
  `tools/deploy-state/README.md` (releases, output), the deploy.yml header.

## Checks

- `tools/cloud-release/tests/test_worker_rollback.py` (11 tests), `.github/scripts/test_worker_release_workflow.py`
  (new: every non-dry-run Worker deploy in every release is preceded by a note of the same directory and config, the
  migrated flag follows the D1 apply, the rollback runs last on failure), `test_composite_actions.py`, `test_wrangler_configs.py` (Links and Watch end with the rollback step), mypy types,
  ruff, actionlint and zizmor.
- `tools/deploy-state/tests/test_desired.py` (Quarantine: failures counted once per run and per commit, success ends
  them, backoff doubles to a day, a newer commit releases at once; a run names itself only when it releases),
  `test_deploy_state_workflow.py` (the failing job), `tools/bazel/ci/test_metrics.py`, Home `release-ledger_test`.

## After merge

- The merge releases every Worker (`Release-All: true`); each release job's log shows a `WORKER_PREVIOUS` line per
  Worker. A real rollback shows only when a check fails.
- A failed release shows `DEPLOY_RELEASE_FAILED` in the record job and a red `Fail while a release waits after its
  failure` job until its backoff ends.
- Next: the VPS units go back to their previous signed release.

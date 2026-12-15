# Workers go back when a check after the release fails

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: cloud-release, ci

## Goal

Green CI does not prove a release works in production. Every Worker release already checks the live Worker after its
deploy (the version and its BUILD_SHA, Access, the app's own probes, the provider identities), but a failed check left
the new version serving until a later commit fixed it.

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
- Docs: `docs/ci-cd.md` "Rollback", `tools/cloud-release/README.md` step 7.

## Checks

- `tools/cloud-release/tests/test_worker_rollback.py` (11 tests), `.github/scripts/test_worker_release_workflow.py`
  (new: every non-dry-run Worker deploy in every release is preceded by a note of the same directory and config, the
  migrated flag follows the D1 apply, the rollback runs last on failure), `test_composite_actions.py`, mypy types,
  ruff, actionlint and zizmor.

## After merge

- The merge releases every Worker (`Release-All: true`); each release job's log shows a `WORKER_PREVIOUS` line per
  Worker. A real rollback shows only when a check fails.
- Next: a release that failed and was rolled back is not retried from the same commit every hour (quarantine on
  `deploy-state`, shown as stuck on 发布), and the VPS units go back to their previous signed release.

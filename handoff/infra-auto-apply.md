# Apply a merged infrastructure change without a dispatch

Branch: claude/project-thread-lzewz1
Status: in-progress
Updated: 2026-12-15

## Done

- `.github/workflows/infra-auto-apply.yml` ("Infra auto apply"): after each failed Personal cloud reconcile run on
  `main`, `.github/scripts/infra_auto.py` reads whether its comparison succeeded and its "Require resolved
  infrastructure drift" job failed, that the run is not this workflow's own follow-up check, and picks `main`'s newest
  commit whose CI succeeded (never one behind the newest Infra apply dispatch, never one without this workflow). That
  commit is checked out and `infra_state.py apply --auto` plans it.
- `apply --auto`: runs only in that workflow (workflow_run on main), takes no expect, confirmation or handoff; holds a
  plan that deletes, replaces or forgets a resource or creates again an object that disappeared outside OpenTofu
  (`resource_drift` deletes); otherwise backs up the state and applies with every Infra apply gate, its own counts and
  fingerprint as the expect. Writes `state=applied|in_sync|held`. After `applied` a second job dispatches the
  reconcile as `check`.
- Tests: `.github/scripts/test_infra_auto_apply.py` (workflow shape, selection with fakes, `Git.has` on a real
  repository), `infra/tests/test_infra_state.py` (`ApplyCommand` auto cases), `test_infra_workflow.py` callers.
- Docs: `infra/README.md` "Apply (P4)", `docs/ci-cd.md` (workflow table, two "I want to" rows), `docs/rebuild.md`,
  `tools/cloud-bootstrap/README.md`, `AGENTS.md`.
- Observed-state ledger: Deploy state also follows Infra auto apply and records its newest decided run
  (`checks.json` `infra_auto_apply`; a 404 before the workflow reaches `main` is no run). It reads 50 reconcile runs
  and up to 8 of their job lists, since most runs after the lane skip their result job, and records `comparison`:
  a reconcile whose comparison job failed (for example because `main` moved on under the lock) reached no verdict.
- Home watches Infra auto apply (`actions_infra_auto_apply_failed`) and Deploy state (`actions_deploy_state_failed`)
  and keeps both enabled; it counts a dispatch by a workflow's job token (`github-actions[bot]`) as a run no person
  started, so the reconcile check after an automatic apply clears `actions_reconcile_failed`. The private ops policy
  gives both codes R-home-32 (the private submodule's pin).

## Remaining

- After merge: the first reconcile run that finds drift shows the selection line `INFRA_AUTO ...` and, for a plan that
  removes nothing, `apply: done` and a reconcile check that passes; Home's two new codes appear only on a failure.

## Evidence

- Local: the two Python test modules above and `infra/tests` (`test_platform_export` needs the Bazel HPKE tool and
  fails the same without this change); ruff, mypy (tools/config/mypy.ini), actionlint and zizmor (pedantic) clean;
  `tools/deploy-state` tests; Home worker vitest (856 tests), web label tests, tsc and eslint.

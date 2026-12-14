# Observed production state on its own branch, and the Actions variables declared in code

Branch: claude/project-thread-lzewz1
Status: in-progress
Updated: 2026-12-14

## Done

- `config/github-variables.toml`: every Actions variable a workflow reads, with its production value (a SHA-256 only
  for the two keys); `.github/scripts/test_deploy_state_workflow.py` holds it to exactly the variables the workflows
  read and to the scopes a fresh account's bootstrap creates.
- `tools/deploy-state/state.py` and `.github/workflows/deploy-state.yml`: on `main` (after reconcile and Infra apply,
  every six hours, on demand) the job records each release unit's newest verified receipt, the private release commit,
  `main`'s CI, reconcile and Infra apply results and the live variables on the orphan branch `deploy-state` through
  the Git Data API, only when something changed; a variable that differs from the file fails the run. Any other branch
  only reads and prints.
- Docs: `docs/ci-cd.md` ("Desired and observed state", the workflow table, two "I want to" rows), `AGENTS.md`,
  `docs/README.md`, `tools/deploy-state/README.md`.

## Remaining

- Merge, then read the first `main` run of Deploy state: `DEPLOY_STATE_PUBLISHED`, the branch `deploy-state` exists and
  `variables.json` shows no drift. A drift there means the file or the live value is wrong: fix the file, or report
  the live value.
- Next on the same thread: Home watches Deploy state (`actions_deploy_state_failed`, with the private ops rule), and a
  Home page that shows desired (`main`) against observed (this branch) per release unit.

## Evidence

- Unit tests: `tools/deploy-state/tests/test_state.py` (fake GitHub API), 18 cases; the workflow and declaration
  checks run in `audit_test`.
- A local read against the real repository (no variables, no write) found a verified release for all 20 units
  (`DEPLOY_STATE releases=20 none=0 unverified=0`).

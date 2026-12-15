# The private repository keeps its own deploy-state ledger; release checks stop trusting GitHub's status filter

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: deploy-state, private-lane

## Goal

This repository's `deploy-state` branch names only the private unit's commit and whether it runs what it should; what
each private application runs belongs in the private repository. The private half (merged there first, pinned here)
writes a ledger document on the runner after a verified release; this change publishes it.

## Done

- The private commit that adds the ledger writer (its `ci/ledger.py`, called by the release entry point when
  `PRIVATE_LEDGER_FILE` is set) reached `main` first through a later pin; this change pins nothing itself.
- `.github/workflows/private-release.yml`: optional secret `private_ledger_key`; the entry point gets
  `PRIVATE_LEDGER_FILE` (a runner file); a new last step `Record the release on the private ledger` (only for
  `release`, only after it succeeded) publishes the file with the key and removes it, printing
  `PRIVATE_LEDGER_UNCONFIGURED` without a key or `PRIVATE_LEDGER_NO_DOCUMENT` without a document. A failed push fails
  the run, so the lane's backoff retries it; a retry with nothing to release writes the same document again.
- Private lane's release job passes `TODOFY_PRIVATE_LEDGER_KEY`; Private operations passes it only for `release`;
  Deploy's two cluster-only callers do not.
- `config/github-secrets.toml` lists `TODOFY_PRIVATE_LEDGER_KEY` (production, `[optional]`), the Secrets sync Adopt
  step reads it, and `tools/cloud-bootstrap/bootstrap_manual_gaps.toml` names it as an optional manual input.
- Docs: `docs/ci-cd.md` (Admit, release and Home), `tools/deploy-state/README.md` (the private application).
- No run list in the release path is filtered by status any more. After the previous change let Deploy fold a CI run
  that the status-filtered list still lacked, its first record released six units and every release refused with
  `RELEASE_CI_NOT_GREEN`: the head-SHA listing filtered by `status=completed` still lacked that run 25 minutes after it
  succeeded, while the plain listing had it. `tools/cloud-release/control.py` (the release's CI check and the receipt's
  CI gate check, which the VPS rollout authorization shares), `.github/scripts/private_lane.py` (`newest_green`,
  `ci_green`) and `tools/deploy-state/state.py` (main's CI, reconcile and Infra apply results) now read the plain
  listing and pick runs by their own status and conclusion.

## Checks

- `.github/scripts` test_private_release_workflow (new: the ledger step's key, place and three outcomes),
  test_private_lane_workflow, test_github_secrets, test_rebuild_parity, test_workflow_lint, test_github_workflows;
  `tools/github-secrets/tests`, `tools/cloud-bootstrap/tests`; actionlint and zizmor on the changed workflows.
- test_private_lane, test_infra_auto_apply, test_reconcile_workflow, `tools/cloud-release/tests`,
  `tools/deploy-state/tests` (a record reads no status-filtered listing); ruff; mypy (test_python_types).

## After merge

- The next Deploy run releases the units whose releases refused (their backoff ends within the hour), and the
  Worker and VPS release checks find the CI run of the commit they release.
- Until the key exists, a release logs `PRIVATE_LEDGER_UNCONFIGURED` and releases as before. The key's creation is a
  private follow-up; once Secrets sync has copied it, the next release logs `PRIVATE_LEDGER_PUBLISHED <commit>`.

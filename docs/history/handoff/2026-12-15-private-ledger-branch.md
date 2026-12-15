# The private repository keeps its own deploy-state ledger, written after each verified private release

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

- Pin the private commit that adds the ledger writer (its `ci/ledger.py`, called by the release entry point when
  `PRIVATE_LEDGER_FILE` is set).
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

## Checks

- `.github/scripts` test_private_release_workflow (new: the ledger step's key, place and three outcomes),
  test_private_lane_workflow, test_github_secrets, test_rebuild_parity, test_workflow_lint, test_github_workflows;
  `tools/github-secrets/tests`, `tools/cloud-bootstrap/tests`; actionlint and zizmor on the changed workflows.

## After merge

- Until the key exists, a release logs `PRIVATE_LEDGER_UNCONFIGURED` and releases as before. The key's creation is a
  private follow-up; once Secrets sync has copied it, the next release logs `PRIVATE_LEDGER_PUBLISHED <commit>`.

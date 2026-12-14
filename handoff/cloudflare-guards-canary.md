# Cloudflare test parity guards, ui-deploy canary, and private pin update

Branch: wave1b-guards-and-cleanup
Status: in-progress
Updated: 2026-12-14

## Done
- Extended `.github/scripts/test_wrangler_configs.py` to enforce exact `compatibility_date` and `compatibility_flags` parity between each Worker's production `wrangler.toml`, its `wrangler.test*.toml` configs, and its runtime test literals.
- Updated `tools/service-catalog/ci_jobs.py` and regenerated `.github/workflows/ci.yml` and `docs/ci-cd.md` so `ui-deploy` acts as the vanguard canary predecessor for every other generated Worker deploy job, and added the same `ui-deploy` wait condition to the hand-kept `model-router-deploy`, `newsletter-console-deploy`, and `website-deploy` jobs.
- Updated `docs/dependency-upgrades.md` to document the `ui-deploy` vanguard canary and weekly `compatibility_date` lockstep.
- Added private repository guards, shared connector digest pinning, and stale manifest comment cleanup (tracked in the private repository's handoff).

## Remaining
- Finish verifying local Bazel checks on both repositories and privacy checks on public handoffs.
- Push private branch, pin its head here, run branch `CI gate`, merge private PR to private `main`, advance submodule gitlink to the merge commit, archive this handoff, and squash-merge.

## Merge order
1. Merge private branch `wave1b-guards-and-cleanup` into private `main` after parent branch `CI gate` is green.
2. Update the `private` gitlink to the private merge commit, archive this handoff, verify branch `CI gate`, and squash-merge to public `main`.

## Evidence
- Local `bazel test //tools/service-catalog:check //handoff:check //.github/scripts:docs_test //.github/scripts:generated_config_test`: 7/7 passed.
- Local `handoff_check.py --repo .` (0 errors, 0 warnings) and `private/ci/handoff_privacy.py --public-root .` (0 findings).
- Local `//.github/scripts:audit_test` verified `test_wrangler_configs`, `test_worker_release_workflow`, `test_workflow_lint`, `test_python_lint`, `test_python_types`, and `test_go_lint`.

## After release
- Confirm same-SHA `CI and deploy`, `Private lane`, and `Personal cloud reconcile` succeed on `main`.

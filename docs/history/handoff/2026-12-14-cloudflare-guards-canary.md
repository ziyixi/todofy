# Cloudflare test parity guards, ui-deploy canary, and private pin update

Branch: wave1b-guards-and-cleanup
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done
- Extended `.github/scripts/test_wrangler_configs.py` to enforce exact `compatibility_date` and `compatibility_flags` parity between each Worker's production `wrangler.toml`, its `wrangler.test*.toml` configs, and its runtime test literals.
- Updated `tools/service-catalog/ci_jobs.py` and regenerated `.github/workflows/ci.yml` and `docs/ci-cd.md` so `ui-deploy` acts as the vanguard canary predecessor for every other generated Worker deploy job, and added the same `ui-deploy` wait condition to the hand-kept `model-router-deploy`, `newsletter-console-deploy`, and `website-deploy` jobs.
- Updated `docs/dependency-upgrades.md` to document the `ui-deploy` vanguard canary and weekly `compatibility_date` lockstep.
- Pinned the matching private repository commit carrying Go/Wrangler test guards, shared connector image digest consolidation, and stale manifest comment cleanup (tracked in the private repository's handoff).

## Remaining
- None on this branch; ready to squash-merge once branch `CI gate` passes on the merged private commit.

## Merge order
1. Private PR merged to private `main` before updating the submodule gitlink here.
2. Verify branch `CI gate` green on this commit, then squash-merge to public `main`.

## Evidence
- Local `bazel test //tools/service-catalog:check //handoff:check //.github/scripts:docs_test //.github/scripts:generated_config_test` passed (7/7).
- Local `handoff_check.py --repo .` (0 errors, 0 warnings) and `private/ci/handoff_privacy.py --public-root .` (0 findings).
- All public and private Bazel test shards passed on branch CI prior to advancing the gitlink to the merged private commit.

## After release
- Confirm same-SHA `CI and deploy`, `Private lane`, and `Personal cloud reconcile` succeed on `main`.

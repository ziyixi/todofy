# Per-application private lane convergence and read-only multi-endpoint reconciliation

Branch: private-lane-per-app-reconcile
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Updated `private/` submodule pin to include per-application Bazel `:release` targets, selective convergence (`ci/converge.py`), scoped per-application environment isolation, privacy-safe `endpoints` + `closures` deployment receipts, and existing-disk backup/structure idempotency.
- Passed `FLEET_REPORT_HMAC_KEY` from `.github/workflows/private-deploy.yml` to `.github/workflows/private-release.yml` while keeping `PRIVATE_RECOVERY_SECRETS` strictly excluded from automated `Private lane` runs (preserving `private-deploy.yml`'s zero-`vars.*` invariant), and updated `.github/scripts/test_private_lane_workflow.py`.
- Extended `.github/scripts/private_revision.py` and `.github/scripts/test_private_revision.py` (strictly read-only) to discover Worker `/healthz` probes for `/healthz` and `/healthz/ops` catalogue entries, accept gateway `build` identities alongside `worker_sha` + `collector_sha`, and verify every probed endpoint against the verified deployment receipt's `endpoints` map.

## After release

- Confirm `Private lane` settles on `main` and writes the multi-endpoint receipt, and verify same-SHA `Personal cloud reconcile` green.

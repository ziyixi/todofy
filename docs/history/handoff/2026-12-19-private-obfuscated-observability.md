Branch: feat/private-obfuscation-observability
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: dashboard

## Done

- Extended `proto/dashboard/ui/v1/releases_view.proto` (without altering closed enum `UnitRelease.State`) with optional `OUTPUT_ONLY` per-unit deferral, hold expiry, last release duration, action/reason attribution fields, and `repeated PrivateWorkflowStatus private_workflows` on `ReleasesView`; regenerated wire/TS/Python artifacts.
- Updated `tools/deploy-state/state.py` to validate and preserve opaque `private_units` and `private_workflows` maps from verified `environment=private` deployment receipts into `releases.json`, and updated `tools/deploy-state/desired.py` to accept pause-only opaque `private:<16hex>` holds in `config/deploy.toml`.
- Extended `tools/bazel/ci/private_test_summary.py` and `.github/workflows/private-check.yml` to support salted HMAC-SHA256 hashing (`--salt-file`), per-package test duration attribution (`PRIVATE_TEST_GROUPS`), and top-10 slowest test reporting (`PRIVATE_TEST_SLOW`) without leaking private target names.
- Extended `.github/scripts/private_catalog.py` to attach optional salted `release_units` and `workflows` unblinding maps from the checked private revision into `PRIVATE_CATALOG`.
- Updated Home Worker (`dashboard/worker/src/{private-catalog,release-ledger,releases-view,state-store,state-views,github-actions,digest}.ts`) and Home Web (`dashboard/web/src/{lib/releases.ts,views/ReleasesView.tsx}`) to unblind per-application private release units with `暂缓` badges, active hold expiry, release duration/reason attribution, and private workflow status + overdue/disabled Ops alerts.

## Verification

- Local Bazel: `//proto:check`, `//proto:breaking`, `//tools/deploy-state/tests:all`, `//tools/bazel/ci:private_test_summary_test`, `//.github/scripts:audit_test`, `//dashboard/worker:lint`, `//dashboard/worker:types_typecheck_test`, `//dashboard/worker/test:{private-catalog,release-ledger,github-actions,digest,runtime_api}_test`, `//dashboard/web:lint`, `//dashboard/web/src:src__views__ReleasesView_test`, `//dashboard/web:ui_check`, `//tools/handoff:all`.

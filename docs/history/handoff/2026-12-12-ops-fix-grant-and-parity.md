# Ops fix-run cryptographic grants, rebuild parity, and private cache isolation

Branch: feat/ops-fix-grant-and-parity
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Completed

- Added optional `public_grant` / `private_grant` fields on `FixAssignment` (`proto/dashboard/ops/v1/ops_agent.proto`) and implemented `dashboard/worker/src/guardrails/fix-grant.ts` (WebCrypto Ed25519 signing with domain separation, public/private scope split, and post-merge public commit scope verification).
- Fixed `dashboard/worker/src/guardrails/gate-round.ts` so `fix_explained` neither consumes daily merge allowance (`handoutsUsed`) nor counts toward `FIX_UNREPORTED_MAX` (`unreported`).
- Wired optional `OPS_FIX_GRANT_KEY` (`DASHBOARD_OPS_FIX_GRANT_KEY`) and derived repository variable `OPS_FIX_GRANT_PUBLIC_KEY` end-to-end through `tools/cloud-bootstrap` (`--mode fresh` / `adopt` + `account_drill.py`), `dashboard/deploy/deploy-vars.mjs`, `.github/actions/release-dashboard/action.yml`, and generated catalog/drift files.
- Updated `.github/workflows/private-check.yml` to pass `OPS_FIX_GRANT_PUBLIC_KEY` via `env:` (preserving legacy `.private-baseline/ops/fix_gate.py` CLI compatibility) and isolated private Bazel `--disk_cache` to an unsaved ephemeral `$RUNNER_TEMP/private-bazel-actions` directory.
- Added machine guardrails:
  - `rule REBUILD-PARITY` (`.github/scripts/test_rebuild_parity.py`, `tools/cloud-bootstrap/bootstrap_manual_gaps.toml`, `tools/rules/rules.toml`, `AGENTS.md`).
  - `.github/scripts/test_private_checkout.py` lock on `fix_gate.py` CLI arguments.
- Expanded `dashboard/worker/test/fixtures/guarded-path-cases.json` with case-sensitivity, submodule boundary, and stage/dotfile cases.
- Initialized `DASHBOARD_OPS_FIX_GRANT_KEY` (`production` environment secret) and matching `OPS_FIX_GRANT_PUBLIC_KEY` (repository variable) via stdin-only zero-echo setup.
- Verified locally with `//tools/cloud-bootstrap/...`, offline `account_drill`, `//dashboard:check`, `//personal-mcp:check`, `//proto:check`, `//.github/scripts:check`, and `@private//ops/...`.

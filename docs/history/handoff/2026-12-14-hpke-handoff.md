# Wave 3C: HPKE MLKEM768-X25519 credential handoffs & salted private failure logs

Branch: wave3c-hpke-handoff
Status: merged
Archived: 2026-12-14

## Completed
- Added zero-dependency Go 1.27.5 RFC 9180 HPKE tool `tools/hpke-tool` (`MLKEM768-X25519` + `HKDF-SHA256` + `AES-256-GCM`) with `keygen`, `fingerprint`, `encrypt`, and `decrypt` subcommands and deterministic golden key/ciphertext tests.
- Upgraded `infra/scripts/platform_export.py` and `.github/workflows/infra-apply.yml` from RSA-CMS (`.cms`) to HPKE `MLKEM768-X25519` (`.hpke`), preserving `production` environment variable `VPS_BOOTSTRAP_CERT` + `export_recipient_sha256` SHA-256 fingerprint gating and conditional `./.github/actions/setup-bazel` installation only on `export_handoff`.
  (Corrected 2026-12-14: this line first said repository variable; `VPS_BOOTSTRAP_CERT` lives only in the `production` environment, and a repository variable of that name would be shadowed by it.)
- Upgraded `tools/bazel/ci/private_failure_logs.py` and `.github/workflows/private-check.yml` to mix the private repository's committed 256-bit salt into the KDF (`PRIVATE-FAILURE-LOGS-2\n`, pure Python stdlib, backwards-compatible with v1) and pinned the private submodule to the matching revision.

## Verification
- `bazel test //tools/hpke-tool:check //infra:check //tools/bazel/ci:private_failure_logs_test //.github/scripts:docs_test`
- `bazel test //.github/scripts:audit_test` (Ruff, mypy, Go lint, workflow lint, visibility, infra-apply workflow checks)
- `python3 tools/handoff/handoff_check.py --repo .`, `python3 private/ci/handoff_privacy.py --public-root .`, `python3 private/ops/check_paths.py --parent . --cases dashboard/worker/test/fixtures/guarded-path-cases.json`
- Follow-up owner key rotation tracked in `handoff/hpke-recipient-rotation.md`.

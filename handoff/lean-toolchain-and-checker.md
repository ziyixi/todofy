# Cross-platform Lean toolchain and contract checker hardening

Branch: feat/lean-toolchain-and-checker
Status: in-progress
Updated: 2026-12-12

## Done

- Added `tools/bazel/lean/toolchain.json` as the single Lean 4.36.0 version/digest manifest (Linux x86-64/arm64, macOS arm64/x86-64) and exposed it through `@lean_toolchain//:toolchain.json`.
- Extended `tools/bazel/lean/repositories.bzl` and `defs.bzl` (`LEAN_COMPATIBLE_WITH`, using explicit `Label(...)` for cross-repository callers) to resolve host Lean archives (keeping `.dylib` shared libraries on macOS alongside `.so` on Linux) so Lean proof tests and downstream contract conformance tests execute locally on macOS Apple Silicon as well as Linux CI.
- Opened `//tools/bazel/lean:check_lean.py`, `:check_lean`, and `:export_cases` to `//visibility:public` (`visibility_baseline.json`: `tools/bazel` 28 -> 31) so the private repository's Lean contracts and rules verification can reuse `lean_contract()` and `check_lean` (`package_group` cannot name another repository).
- Hardened `tools/bazel/lean/check_lean.py` to reject `partial`, `initialize`, and `@[init]`, handle multi-attribute theorem headers and dotted `namespace`/`end` blocks, and preserve string literals during comment stripping.

## Remaining

- Verify all Lean contracts, downstream contract conformance suites, visibility/python audits, and Linux branch CI.
- Archive this handoff file before squash-merging to `main`.

## Merge order

- Standalone parent PR; prerequisite for subsequent Lean contract and private-submodule waves.

## Evidence

- macOS arm64 local: `bazel test --lockfile_mode=error //tools/bazel/lean/... //contracts/... //model-router:budget_gate_test //model-router/worker/test:budget_test //packages/edge-auth/test:admission-contract_test //handoff:check //.github/scripts:docs_test` — all 26 targets passed with 0 skipped.
- `python3 private/ci/handoff_privacy.py --public-root .`: 433 files, 0 findings.
- Pending Linux branch `CI gate`.

## After release

- No production deploy affected (build/test tooling only); verify `main` `CI gate` and same-SHA `Personal cloud reconcile`.

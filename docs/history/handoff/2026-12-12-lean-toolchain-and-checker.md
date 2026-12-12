# Cross-platform Lean toolchain and contract checker hardening

Branch: feat/lean-toolchain-and-checker
Status: merged
Archived: 2026-12-12

## Done

- Added `tools/bazel/lean/toolchain.json` as the single Lean 4.36.0 version/digest manifest (Linux x86-64/arm64, macOS arm64/x86-64) and exposed it through `@lean_toolchain//:toolchain.json`.
- Extended `tools/bazel/lean/repositories.bzl` and `defs.bzl` (`LEAN_COMPATIBLE_WITH`, using explicit `Label(...)` for cross-repository callers) to resolve host Lean archives (keeping `.dylib` shared libraries on macOS alongside `.so` on Linux) so Lean proof tests and downstream contract conformance tests execute locally on macOS Apple Silicon as well as Linux CI.
- Hardened `tools/bazel/lean/check_lean.py` to reject `partial`, `initialize`, and `@[init]`, handle multi-attribute theorem headers and dotted `namespace`/`end` blocks, and preserve string literals during comment stripping.
- Opened `//tools/bazel/lean:check_lean.py`, `:check_lean`, and `:export_cases` to `//visibility:public` (`visibility_baseline.json`: `tools/bazel` 28 -> 31) so the private repository's Lean contracts and rules verification can reuse `lean_contract()` and `check_lean` (`package_group` cannot name another repository).

## Checks

- macOS arm64 local: `bazel test --lockfile_mode=error //tools/bazel/lean/... //contracts/... //model-router:budget_gate_test //model-router/worker/test:budget_test //packages/edge-auth/test:admission-contract_test //handoff:check //.github/scripts:docs_test` — all 26 targets passed with 0 skipped.
- Linux branch `CI gate` passed on `bde253be` (all Bazel Python, Node, workerd, artifact, and private checks green).
- `python3 private/ci/handoff_privacy.py --public-root .`: 0 findings.

## Remaining

- After merging to `main`, confirm same-SHA `CI gate` and `Personal cloud reconcile`.

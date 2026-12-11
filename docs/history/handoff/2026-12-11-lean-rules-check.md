# Check a private application's rules library with a pinned Lean toolchain

Branch: claude/graph-lean-179697652518230
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `@lean_toolchain` (`tools/bazel/lean/repositories.bzl`, registered in MODULE.bazel): the official Lean 4.36.0
  Linux x86-64 archive, sha-pinned, trimmed to the `lean` binary, its shared libraries and the core library's
  compiled modules (about 580 MB of the 3 GB toolchain). Only a private check uses it, and only on Linux x86-64.
- The private gitlink stays as main has it: this PR lands the repository first, so the private PR whose two new
  tests use it (one compiles and audits a rules library, the other proofs generated from synthetic data) can merge
  without breaking a later pin. Those tests already ran here against that private PR and passed.
- `tools/bazel/lean` is visible to `//tools` only; the generated repository's targets stay public because the
  private repository names them, so the `tools/bazel` visibility ceiling moves from 27 to 28.

## Remaining

- Nothing. Merged as #461; the next pin that includes the private PR runs its tests with this repository.

## Merge order

Before the private PR.

## Evidence

- The private library's tests passed in this PR's CI while it pinned the private PR (Plan and check private
  targets); `test_audit_sources.py` and `test_visibility.py` pass locally.

## After release

- Nothing deploys: the rules library is a check only.

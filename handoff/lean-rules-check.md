# Check a private application's rules library with a pinned Lean toolchain

Branch: claude/graph-lean-179697652518230
Status: in-progress
Updated: 2026-12-11

## Done

- `@lean_toolchain` (`tools/bazel/lean/repositories.bzl`, registered in MODULE.bazel): the official Lean 4.36.0
  Linux x86-64 archive, sha-pinned, trimmed to the `lean` binary, its shared libraries and the core library's
  compiled modules (about 580 MB of the 3 GB toolchain). Only a private check uses it, and only on Linux x86-64.
- The private gitlink moves to the private PR whose two new tests use it: one compiles and audits a rules library,
  the other compiles and audits proofs generated from synthetic data.

## Remaining

- Re-pin to the private merge commit before merging.

## Merge order

After the private PR.

## Evidence

- The private library's tests pass locally with the new repository; `test_audit_sources.py` passes.

## After release

- Nothing deploys: the rules library is a check only.

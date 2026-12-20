Branch: deps/bazel-protobuf-20261219
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: dependencies

## Done

- Upgraded Bazel from `9.3.3` to `9.4.0` across `.bazelversion`, `.github/actions/setup-bazel/action.yml` (verified Linux x86_64 SHA-256), `.github/scripts/test_bazel_setup.py`, workflow Bazel cache keys, `proto/README.md`, `proto/tools/ensure.mjs`, `tools/bazel/ci/graph_test.py`, and `tools/container-release/test_build.py`.
- Upgraded Bazel modules in `MODULE.bazel` and refreshed `MODULE.bazel.lock`:
  - `aspect_rules_js`: `3.5.2` → `3.6.1`
  - `rules_python`: `2.4.6` → `2.5.2`
  - `protobuf`: `36.2` → `37.1`
  - `rules_go`: `0.65.0` → `0.66.0`
  - `gazelle`: `0.54.0` → `0.55.0`
  - `rules_oci`: `2.3.0` → `2.3.5`
  - `rules_pkg`: `1.3.0` → `1.4.0`
  - `bazel_lib`: `3.7.0` → `3.9.0`
  - `bazel_skylib`: `1.9.0` → `1.9.2`
  - `yq.bzl`: `0.3.4` → `0.4.0`
  - Pinned `apple_support` `2.14.0` directly to resolve the `coverage_enabled` feature collision between `rules_cc 0.2.31` and transitive `apple_support 2.11.0` on macOS.
- Upgraded coupled Python Protobuf runtime (`protobuf` `7.36.1` → `7.37.0`, `types-protobuf` `7.35.1.20260827` → `7.35.1.20261215`) in `pyproject.toml` and `uv.lock`.

## Verification

- Local Bazel 9.4.0: `//proto:check` (all TS + Python wire/schema/API lint tests), `//tools/bazel/test:all`, `//tools/bazel/ci:all`, `//tools/container-release:all`, `//tools/handoff:all`, `//.github/scripts:audit_test`.

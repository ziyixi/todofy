# Export cross-platform Linux Lean 4 repository rule for immutable private engine image

Branch: private-engine-oci-image
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Added an optional `platform` attribute and `:lib_files` filegroup to `lean_toolchain` in `tools/bazel/lean/repositories.bzl` and registered `@lean_toolchain_linux_x86_64` in `MODULE.bazel` so Linux `x86_64` container layers pack the trimmed Lean 4 toolchain deterministically from any host OS.
- Advanced `private/` submodule pin to replace mutable projected engine/seed ConfigMaps with a Bazel-built immutable OCI image carrying an independent cached Lean 4 layer and `--read-only` container verification.

## After release

- Confirm `Private lane` publishes and converges the digest-pinned OCI image and verify same-SHA `Personal cloud reconcile` green on `main`.

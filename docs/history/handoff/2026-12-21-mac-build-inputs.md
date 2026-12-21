# Avoid Mac builds for unrelated catalog upgrades

Branch: fix/mac-build-catalog-inputs
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Keep the Buf pin as a native build input and check catalog-only changes before assigning a macOS runner. Use the same macOS generation as the last successful native build.

## Evidence

The generator reads the catalog's Buf pin. The filter retained Buf updates, mixed native changes and manual builds. Replaying the catalog-only diffs from #892 and #895 avoided both native builds. All 10 local Bazel targets passed, including parity and the workflow audit. Check the branch Mac build and the normal main release. The runner version matches the previous successful ARM64 build and cannot guarantee capacity.

# Avoid Mac builds for unrelated catalog upgrades

Branch: fix/mac-build-catalog-inputs
Status: in-progress
Updated: 2026-12-21

## Work

Keep the Buf pin as a native build input and check catalog-only changes before assigning a macOS runner. Use the same macOS generation as the last successful native build.

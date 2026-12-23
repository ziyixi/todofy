# Run the observer's filesystem and full-disk tests on macOS

Branch: codex/filesystem-block-units
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Changes and verification

Use the filesystem allocation unit native to each host. Linux still reads Frsize. Darwin reports its block count in Bsize units. Run limited macOS fault processes with POSIX 512-byte blocks and refuse to launch if setting the limit fails.

The observer first failed to compile on macOS, then its original full-disk test allowed an 864-byte write under a requested 512-byte cap. A local synthetic measurement found an actual limit of 1,024 bytes. It now measures 512. The unchanged assertion passes, together with all seven targeted Bazel checks and the Linux amd64 cross-build.

The checks included the observer, both services' fault suites, the test harness, lint, types and handoff. No measurement code remains.

## Merge order

Merge before the host recovery drill. Verify the ordinary main checks and release receipts.

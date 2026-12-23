# Use short relative sockets in isolated system bus tests

Branch: codex/short-test-sockets
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Changes and evidence

The default macOS temporary directory expanded the synthetic socket names to 109–126 bytes. The original test logged 17 bind errors. Listen and dial from inside the test's private directory, giving each simulated bus its own short subdirectory. The missing-socket case now also exercises a valid path.

All three uncached runs of the complete system bus test passed on the default host path, including the two concurrent listeners, identity refusal and timeouts. The handoff test also passed. No production code or test timeout changed.

## Merge order

Independent test fixture. Verify normal main checks after merging.

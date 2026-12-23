# Compare the restore subprocess against its physical scratch directory

Branch: codex/canonical-test-root
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Changes and evidence

On macOS the synthetic restore process reported a physical working directory while the test constructed its expected path under a symlink. Resolve only the host temporary directory before creating the test repository. Keep the child command, exact working-directory and argument comparisons, and symlink safeguards unchanged.

The original restore suite failed one of nine cases. Both restore suites, types, lint and handoff now pass with Bazel's default temporary environment. No restore was run outside the synthetic fixture.

## Merge and follow-up

Independent test change. Check the ordinary main workflow.

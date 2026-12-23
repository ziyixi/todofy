# Exercise host recovery from synthetic backups

Branch: codex/h38-host-recovery
Status: in-progress
Updated: 2026-12-23

## Done

Compared the saved branch with its merge base and identified the host recovery group.

## Remaining

Integrate the host and code backup drill with the current account comparison. Keep the existing
cleanup boundary and both directions of the comparison. Verify each change with synthetic inputs.

## Merge order

Review the public change before the following rebuild groups.

## Evidence

Local Bazel checks pending. No live credentials, hosts, archives or personal records are involved.

## After release

Inspect the normal workflows. A real recovery needs separate authorization.

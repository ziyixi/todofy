# Recover Tasks in the rebuild drill

Branch: codex/h38-tasks-recovery
Status: in-progress
Updated: 2026-12-23

## Done

Compared the saved Tasks change with the current application and the shared D1 restore interface.

## Remaining

Restore a fresh account from a complete synthetic backup. Preserve supported older copies, existing migrations,
the lifecycle contracts and the mail binding. Verify writes during recovery and compare restored rows.

## Merge order

The shared D1 recovery interface and earlier rebuild groups land first.

## Evidence

Local checks pending. All tests use invented data.

## After release

Verify the normal backup and copy through existing monitoring.

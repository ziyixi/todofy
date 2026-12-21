# Keep the last drill-proven Mail Hero copy during rotation

Branch: feat/mail-hero-copy-pin-proven-snapshot
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Use Storage's existing successful drill record to keep the proven snapshot and its shared objects alongside the newest seven. Require its manifest at cleanup and verify pinned retention with the contract cases.

## Evidence

The new coverage exposed premature retirement before the change. All 83 local Bazel targets passed, including the pinned contract cases, both applications, generated catalog and rebuild checks, Home reporting and the workflow audit. A workerd test verifies that an existing pin survives restart and Storage refuses a cleanup missing its root. Synthetic tests cover failure, pin movement, shared objects after local rotation and the root bound. Confirm the next natural drill separately in storage-backup-live-checks.

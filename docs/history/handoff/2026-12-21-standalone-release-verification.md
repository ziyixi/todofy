# standalone release verification

Branch: fix/standalone-vps-release-verify
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

Allow a later ready summary for standalone releases. Keep the workload evidence and paired release checks intact.

## Remaining

Check the final branch gate before merging.

## Merge order

Independent public change.

## Evidence

The new concurrent release case failed on the previous verifier. The other 32 cases passed.
After the fix, all three release test targets and the handoff check passed without cached test results.

## After release

Check that Deploy records the ready gateway and Home shows convergence.

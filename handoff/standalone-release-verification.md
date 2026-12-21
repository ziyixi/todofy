# standalone release verification

Branch: fix/standalone-vps-release-verify
Status: in-progress
Updated: 2026-12-21

## Done

Allow a later ready summary for standalone releases. Keep the workload evidence and paired release checks intact.

## Remaining

Verify the release client tests and the branch gate.

## Merge order

Independent public change.

## Evidence

The new concurrent release case failed on the previous verifier. The other 32 cases passed.

## After release

Check that Deploy records the ready gateway and Home shows convergence.

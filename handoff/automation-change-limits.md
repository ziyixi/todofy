# automation change limits

Branch: feat/bound-automation-changes
Status: in-progress
Updated: 2026-12-21

## Done

Document the minimal change contract for automated maintenance and pin its companion checks. Preserve the current tool permissions.

## Remaining

Verify compatibility with the public base, merge the companion change and re-pin.

## Merge order

Verify the initial pin and the order check, then require the final gate after the pin update.

## Evidence

Local checks exercise the new gate with synthetic commits. Branch CI continues to use the trusted base pin.

## After release

Check the final main run and reconciliation. Review-mode drafts stay with their human reviewer.

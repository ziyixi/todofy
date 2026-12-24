# Accept the private lane as the only private release path

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: private-lane, ci
Check: owner: delete unused GitHub repository variable PRIVATE_LANE

## Done

CI no longer releases the private application; the Private lane is the only path. Observed after the merge on 2026-12-08: main CI had no
private release job, and the lane run and its reconcile settled.

## Remaining

1. The owner deletes the repository variable `PRIVATE_LANE`, which nothing reads. GitHub asks the owner to confirm
   access (a passkey) before it deletes a variable.

Delete this file once item 1 is observed.

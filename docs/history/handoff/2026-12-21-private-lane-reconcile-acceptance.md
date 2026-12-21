# Accept reconciliation following the private lane

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: private-lane, reconcile
## Evidence

Reconciliation follows the private release lane. A skipped comparison can appear alongside each effective
run, shortening the useful history in a ten-row page. Previous acceptance covered both a failed lane
and a later successful recovery. Deployment and run identifiers remain in Actions.

## Disposition

Home now reads 30 recent runs within the same request and byte budgets. A regression case places the decisive failure after 29 skipped runs.

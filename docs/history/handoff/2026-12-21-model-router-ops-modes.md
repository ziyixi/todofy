# Model Router Ops modes

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: model-router, dashboard
Check: owner: confirm Model Router Ops mode controls in Home

## Remaining

Model Router's Ops currently reports maintenance in `modes` while deriving health from request/backup signals; this
differs from the general ops-v1 maintenance/down rule and is tracked separately.

## Disposition

Maintenance now returns down with the critical maintenance signal while retaining other evidence. Normal and paused states have separate runtime coverage.

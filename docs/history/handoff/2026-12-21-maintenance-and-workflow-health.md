# Report Router maintenance and extend Home’s workflow lookback

Branch: fix/ops-maintenance-health-and-reconcile-page-size
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Expose the maintenance stop in operational health and read thirty recent workflow runs so a skipped comparison does not hide a failure.

## Evidence

Both regression targets failed before the change. All 158 local targets passed afterward. A synthetic failure behind 29 skipped results is visible, and the real Ops binding returns down with the critical signal while preserving backup warnings in maintenance. The one MiB limit and the tick call budget are unchanged. Verify both releases without enabling maintenance in production.

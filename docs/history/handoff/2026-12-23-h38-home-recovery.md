# Recover Home from a verified backup before accepting new writes

Branch: agy/h38-home-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: dashboard, backup, rebuild

## Changes

- Gates Home (`HomeState`) owner mutations and background state writes behind automatic restore readiness while keeping its half-hourly ticks waking other Workers so they can fetch and restore their own backups first.
- Reports `maintenance_mode` in Home's status and alert guidance (`dashboard/web/src/lib/alert-guidance.ts`, `labels.ts`, `item-codes.json`).
- Adds `tools/rebuild-drill/apps/home.ts` verifying usage windows, website sync receipts, and complete state comparison across synthetic account rebuild.

## Verification

- `//dashboard:check`, `//tools/rebuild-drill:check`, `//handoff:check`, `//.github/scripts:docs_test`

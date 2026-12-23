# Recover the summary ledger on an empty database

Branch: codex/h38-summary-recovery
Status: in-progress
Updated: 2026-12-23
Area: todofy, backup, rebuild

## Done

Reviewed the single-writer coordinator, the existing root-level manifest, the restore tool and the account drill.
The current release can accept mail before a lost database has recovered.

## Remaining

Cover that gap with a synthetic failure. Integrate the D1 host, keep existing maintenance and guard semantics, verify
restoration across migrations and restarts, and exercise the actual account lifecycle using the public interfaces.
Retain old backup readers and non-recovery assertions.

## Merge order

Land the shared D1 host first. Reconcile the drill inputs with the other application changes before merging.

## Evidence

No new checks yet. Tests and the drill will use synthetic data only.

## After release

Verify the usual gate, reconciliation and scheduled backup status. No live restore is requested.

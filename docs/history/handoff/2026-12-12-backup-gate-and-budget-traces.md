# Tighten backup gate, add Lean waiver ratchet, and replay ModelBudget multi-step traces

Branch: feat/backup-gate-and-budget-traces
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Completed

- Closed the 3 backup retention pinning gaps without adding any waiver to `contracts/backup-retention-v1/exceptions.toml`:
  - `mailsort/worker/src/backup.ts`: pinned the drill-proven backup prefix (`provenBackup(drillRecord(deps.kv))`) in `applyRetention`, updated `mailsort/worker/test/retention-contract.test.ts`, and flipped `mailsort` to `pins_proven: true`.
  - `watch/worker/src/backup.ts` & `watch/worker/src/state.ts`: pinned the drill-proven backup prefix and its referenced evidence objects in `applyRetention`, updated `watch/worker/test/retention-contract.test.ts` (including evidence preservation past `KEEP`), and flipped `watch` to `pins_proven: true`.
  - `storage/worker/src/drill.ts` & `storage/worker/src/vps-copy.ts`: persisted `ok_backup` on `DrillResult` across failed drills, exported `provenBackup`, pinned the proven VPS copy in `copyRetention`, added unit tests in `drill.test.ts`, `vps-copy.test.ts`, and `retention-contract.test.ts`, and flipped `storage-vps-copy` to `pins_proven: true`.
- Tightened `contracts/backup-retention-v1/Gate.lean` by removing the `neverDeletedCopy` shortcut and deriving `deletes` from `!(cleanups impls place a.id).isEmpty` for both `.self` (`.bucket`) and `.storage` (`.copy`), and exposed `//contracts/backup-retention-v1:gate_lib` for the private thin backup gate without increasing `//visibility:public` count.
- Added shrink-only Lean waiver ratchet `.github/scripts/test_lean_waivers.py` (`rule LEAN-CONTRACT`) registered in `tools/rules/rules.toml`.
- Added 150 deterministic PRNG multi-step ledger traces and 7 multi-step ledger mutants to `contracts/model-budget-v1/ModelBudget.lean`, updated `model-router/worker/test/budget.test.ts` (`statement` 64-hex and trace count checks), and added `model-router/worker/test/runtime-budget-contract.test.ts` replaying all 150 traces against the real SQLite `Store` (`start`/`finish`/`startBatch`/`settleBatch`/`monthlyCallerTotal`/`runningCount`) and `admit()`.
- Verified locally with `//contracts:check`, `//mailsort/worker:check`, `//watch/worker:check`, `//storage/worker:check`, `//model-router/worker:check`, `//.github/scripts:check`, and `@private//ci:check`.

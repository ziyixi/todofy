# Recover Mailsort, Personal MCP, and Watch before accepting writes

Branch: codex/h38-worker-recovery
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: mailsort, personal-mcp, watch, backup, rebuild

## Changes

- Gates Mailsort, Personal MCP, and Watch empty stores behind automatic backup discovery and restore before accepting new writes or resuming background jobs, while reporting `maintenance` during recovery.
- Adds `emptyStore` and optional `ready` hook to `tools/backup/testing/index.ts` and `tools/status/testing/index.ts` so fault suites wait for initial backup checks before exercising writes; waits for Mailsort's initial alarm pass (`readyMailbox`) before calling `initializePriorities`.
- Adds `tools/rebuild-drill/apps/{mailsort,personal-mcp,watch}.ts` and supports dynamic `lost(before)` callbacks in `tools/rebuild-drill/src/{account,drill.test}.ts`.
- Updates `contracts/ops-v1/README.md` and each app's backup documentation.

## Verification

- Local Bazel uncached (`--jobs=2 --local_test_jobs=1 --nocache_test_results`): `//:format -- --check`, 71/71 targets passed (`//mailsort:check`, `//personal-mcp:check`, `//watch:check`, `//tools/rebuild-drill:check`, `//handoff:check`), plus `//mailsort/faults:fault_test` passed 3/3 consecutive uncached runs.
- `private/ops/check_inventory.py`: `OPS_INVENTORY_OK`.

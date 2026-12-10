# Shared backup verification kit

Branch: claude/project-thread-b2kqyz
Status: in-progress
Updated: 2026-12-10

## Done

- New `packages/backup-kit` (`@ziyixi/backup-kit`, TypeScript source, no runtime dependency). `src/verify.ts` holds
  the `backup_verify` steps that Home, Personal MCP and Tasks each had a copy of:
  - `readParts` and `manifestParts` read a manifest of the app's format. The app supplies its families: Home's
    tables, Personal MCP's tables plus KV keys, or Tasks' `tasks.tables`.
  - `checkedParts`, `checkPart`, `verifyStep`, `startProgress`, `verifyEnd` and `verifyOps`.
  - The bounds and codes are unchanged.

  One behaviour change: an oversized manifest's body is now cancelled before `manifest_invalid`, as all three
  already did for a part of the wrong size.
- The three apps' `backup-verify.ts` keep their runs: state, refusals, Alarm timing, retries and the ledger or queue
  end. They take the steps from the kit and re-export the names their tests import. Their worker BUILDs add the kit
  (`kits` for Home and Personal MCP; `:node_modules/@ziyixi/backup-kit` in Tasks' hand-written BUILD), and each test
  package links it where `backup-copy` was already linked.
- The three apps' `docs/backup.md` name the kit.
- Shared-code baseline: source 3597 → 3330. Test 3034 → 3042: the kit's own test fixture overlaps Personal MCP's by a
  few lines.
- Deviation from the review doc, which suggested extending `packages/backup-copy`: the kit is a separate package
  because changing backup-copy's sources would re-release all 7 Workers that compile it.

## Evidence

- `bazel test //packages/backup-kit:check //personal-mcp/worker/... //dashboard/worker/... //tasks/worker/...`: all
  pass, including the workerd runtime suites (ops-catalog, op-queue, second-copy).
- Release reach: Home, Personal MCP and Tasks only.

## After merge

- The three Workers release. The next scheduled `backup_verify` in each app should still end `succeeded`. Home's
  backup overview shows when it last ran.

## Next

- C2 continues: the restore CLI (`tools/backup-restore.ts` copies), the backup write engines, and restore with a drill
  entry (restore into a scratch object, check row counts and digest, then delete). When the drill entry lands, tell
  the migration thread.

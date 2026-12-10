# Shared backup kits: verification and the owner-run restore tools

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
- New `tools/backup-restore/restore-kit.mts` (Node built-ins only, with its own tests). It holds the steps that the five
  owner-run tools `<app>/tools/backup-restore.ts` (the links app, Mailsort, Personal MCP, Tasks, Watch) took alike:
  - options and bucket names;
  - the app's wrangler, for R2 get, put and has, and for `d1 execute`;
  - owner-only downloads and outputs outside the repository;
  - `--backup` or `latest.json`;
  - part checks (`familyRows`), D1 literals, the restore target's config, and `runTool`.

  Each tool keeps its manifest shape, restore rules and commands, and the messages it prints are unchanged, except
  that Tasks' `config`/`sql` refusals now read like the links app's ("the output is inside the repository", "the output
  exists or cannot be created"). Model Router's tool reads another layout and is left as it is.
- `.github/scripts/test_app_isolation.py`: an app's own top-level `tools/` may import `tools/`. This generalizes Model
  Router's existing exception. Release reach of the five tools and the kit is empty. AGENTS.md says so.
- Shared-code baseline: source 3597 → 2982 (3330 after the verifier, then the restore tools). Test 3034 → 3042: the
  verifier kit's own test fixture overlaps Personal MCP's by a few lines.
- Deviation from the review doc, which suggested extending `packages/backup-copy`: the kit is a separate package
  because changing backup-copy's sources would re-release all 7 Workers that compile it.

## Evidence

- `bazel test //packages/backup-kit:check //personal-mcp/worker/... //dashboard/worker/... //tasks/worker/...`: all
  pass, including the workerd runtime suites (ops-catalog, op-queue, second-copy).
- `bazel test //tools/backup-restore:check` and the five apps' `tools` checks and `worker/...` suites (236 tests,
  including the workerd runtime suites that import the tools): all pass. `//.github/scripts:check` passes.
- Release reach: Home, Personal MCP and Tasks only (the verifier). The restore tools and their kit reach none.

## After merge

- The three Workers release. The next scheduled `backup_verify` in each app should still end `succeeded`. Home's
  backup overview shows when it last ran.

## Next

- C2 continues: the backup write engines, and restore with a drill entry (restore into a scratch object, check row
  counts and digest, then delete). When the drill entry lands, tell the migration thread.

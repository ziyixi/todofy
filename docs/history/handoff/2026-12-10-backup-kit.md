# Shared backup kits: verification, the daily backup job and the owner-run restore tools

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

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
- `src/write.ts` holds the daily backup job of a Durable Object's SQLite that Personal MCP wrote and Home and Storage
  copied (about 1,000 lines across the three). `sqlBackup(config)` binds it to one app's format, schema version,
  daily minute, excluded tables and manifest `excluded`, read order (`rowid` for Home and Personal MCP, `key` for
  Storage), Storage's row filters, the no-data rows, Personal MCP's KV family (`kvSkip`) and manual backups. The
  layout, the manifest's bytes (field order, `JSON.stringify(manifest, null, 1)`), R2 metadata, bounds, retention, logs
  and the KV state's field names are what the apps wrote, so a job running across the release goes on and the apps'
  restores and second copies read old and new backups alike. Two harmless changes: every app now stores a new
  scheduled job's state before its first step awaits R2 (Personal MCP did; Home and Storage stored it after), and every
  app stores the step's state in `transactionSync`.
  - Each app's `worker/src/backup.ts` keeps what is its own (format, schema version, excluded tables, schedule, Home's
    digest conditions and verification facts, Personal MCP's state keys) and re-exports the names its other modules
    and tests import. Personal MCP's `BackupState` type keeps the KV cursor required.
  - Storage's worker adds the kit (`kits`, package.json, `:backup` deps, unit and workerd test links), and all four
    Worker artifacts (Home, Personal MCP, Storage, Tasks) list the kit's link, as they list their other kits.
  - `test/write.test.ts` runs the job over node:sqlite and an in-memory bucket and pins the manifest's bytes, rowid
    and key order, the KV family, splitting at 4 MiB, the empty store, failures and retries, manual jobs and
    retention.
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
- Shared-code baseline: source 3597 → 2385 (3330 after the verifier, 2982 after the restore tools, then the job). Test 3034 → 3042: the
  verifier kit's own test fixture overlaps Personal MCP's by a few lines.
- Deviation from the review doc, which suggested extending `packages/backup-copy`: the kit is a separate package
  because changing backup-copy's sources would re-release all 7 Workers that compile it.

## Evidence

- `bazel test //packages/backup-kit:check //personal-mcp/worker/... //dashboard/worker/... //tasks/worker/...`: all
  pass, including the workerd runtime suites (ops-catalog, op-queue, second-copy).
- `bazel test //tools/backup-restore:check` and the five apps' `tools` checks and `worker/...` suites (236 tests,
  including the workerd runtime suites that import the tools): all pass. `//.github/scripts:check` passes.
- `bazel test //packages/backup-kit:check //storage/worker:check //dashboard/worker:check //personal-mcp/worker:check`
  (minus Storage's CPU benchmark) after the job moved: all pass, including the three apps' unit and workerd backup,
  restore, second-copy and ops suites and their lints.
- Release reach: Home, Personal MCP, Storage and Tasks (Tasks only for the verifier). The restore tools and their kit
  reach none.

## After merge

- Four Workers release. The next daily backups (Personal MCP 05:23, Home 05:47, Storage 06:13 UTC) are the first ones
  the shared job writes: each should end `ok` and the next scheduled `backup_verify` (Home, Personal MCP, Tasks) should
  still end `succeeded`. Home's backup overview shows both. Storage's monthly restore drill reads one of them.

## Next

Carried by the next branch's own handoff:

- C2 continues: the D1 backup jobs (Tasks, Links), Mailsort's and Watch's jobs (other layouts; they can take the
  leaf steps), and restore with a drill entry (restore into a scratch object, check row
  counts and digest, then delete). When the drill entry lands, tell the migration thread.

# Shared Worker test harness pieces

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- `tools/worker-test/worker-test.mts` holds what the Workers' workerd harnesses repeated: the esbuild bundle of the
  Worker (`workerBundler`, one build per entry and test file; platform, main fields, conditions, externals, loaders and
  symlink handling are options), Miniflare's log capture, an owner's mutation headers, D1 migrations as wrangler applies
  them, a probe Worker's calls, request IDs, Status reasons (`reasonOf`), rejections, the shared compatibility date and
  D1's row meter (`measuredReads`). Node builtins only; each harness passes its own esbuild `build`.
- Its own checks: `//tools/worker-test:check` (type check of the declarations and node:test unit tests).
- Harnesses of Home, Fleet, Links, Mailsort, Model Router, Newsletter console, Recall, Storage, Tasks and Watch use it.
  Each keeps its own Workers, bindings, fakes and test-facing methods; Tasks keeps its trigger-aware migration splitter,
  Fleet and the Newsletter console keep their own compatibility date.
- Runfiles: each app's `test:runtime_helpers` (Tasks: the runtime tests, the browser server and the import tools'
  D1 tests; Model Router: its runtime test data) depends on `//tools/worker-test:lib`; `worker_package` adds `//tools/worker-test:types` to the
  runtime type check and lint, and the lib to the smoke test. Nothing in a release graph depends on it
  (`bazel query 'attr(tags, "release:", //...) intersect rdeps(//..., //tools/worker-test:lib + //tools/worker-test:types)'`
  is empty), so no Worker re-releases.
- The deploy checks that the harness runs the committed compatibility date (Home, Links, Mailsort, Recall, Watch) read
  the shared date where a harness names `COMPATIBILITY_DATE`; their `test:runtime_metadata` carries the tool.
- The shared-code baseline's test count drops from 3205 to 3018 copied lines.

## Evidence

- Local Bazel: lint, type checks and every runtime test of the ten apps, `//tools/worker-test:check`,
  `//.github/scripts:check` and `//handoff:check` pass; each runtime test's runfiles list the tool.
- Branch CI green (the first run found the deploy compatibility-date checks and Tasks' import tests, fixed in the
  second commit; Mailsort's backup runtime test failed once on a local `wrangler r2 object get` and passed on re-run).

## Open

- Personal MCP's and Todofy gateway's harnesses still bundle on their own (different shapes); move them when they are
  next touched.

## Merge order

- Independent of other open branches.

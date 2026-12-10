# Home has room for a new app, and its tests take one

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Why

- The demo trial of `tools/new_app.py` (PR 428) failed the private gate: Home's tick was at 45 of 45 outbound calls
  and its refresh at 24 of 24 with the private catalog. The owner chose to size Home for the paid plan (2026-12-10).
- A dozen of Home's tests listed today's apps by hand, and the view and CPU budgets had no room for one more.

## Done

- `MAX_OUTBOUND_PER_TICK` 60, `MAX_OUTBOUND_PER_REFRESH` 32; `MAX_WORKER_CALLS` 30 (Cloudflare: 32 Worker invocations
  per request, each service binding call one): `workerCallsPerTick()` in the registry check, `queueWorkerCallsPerAlarm()`
  in the op-queue test. AGENTS records Home's exception to the Free-tier sizing.
- Home's tests read the registry: harness stubs and bindings, flows maps, contract services, `calledMethods`, digest,
  evaluation and golden fixtures, drift step counts; pinned orders keep the design's apps and let a new one join.
- `viewBodyBudget` / `viewRowsRead` grow per source beyond the 17 measured; the cold tick CPU bound is 22 ms (CI was at
  20.1-20.2 ms on main) plus 0.5 ms per added source.
- The new-app template's Worker tsconfig extends `tools/config/tsconfig.worker.json`.
- The demo's CI run failed `runtime_api-cpu_test`: a guard override's warm median 3.24 ms over the views' 3 ms bound.
  It re-runs the digest over every status, so it sits at 2.4-3.0 ms without a new app (main was already at the edge)
  and one app adds about 0.1-0.3 ms. It now has its own bound, 4 ms plus 0.3 ms per added source.

## Trial

- `demo/` from `tools/new_app.py demo` was committed for CI runs (8cf4797), then reverted. The first run found the guard
  override's CPU bound above; with it fixed (897ce8e) every check passed with 18 apps, the private gate included
  (registry check, private catalogue, Home's budgets), so the next app needs no edit outside its own directory and the
  generated files.

## Checks

- Local with `demo/`: `bazel test //dashboard/...` (all 110), `runtime_api-cpu_test` at 2.74 ms < 4.30, `//demo:check`, catalog/completeness `--check`,
  `test_visibility.py`, `test_app_isolation.py`, `test_shared_code.py`.

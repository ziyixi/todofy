# Remove the expired owner API compatibility routes

Branch: claude/project-thread-6hrg77
Status: merged
Archived: 2026-12-11

## Done

- Every old-client window of [History](../../history.md#owner-api-compatibility) had closed (Mail Hero 2026-11-01,
  Home and Todofy 2026-11-02, Mailsort 2026-11-10). Their compatibility layers are removed; the history section is
  now a dated note and still says that the dates never authorised deleting legacy fixtures, schemas, event
  identities or migrations.
- Home (`dashboard/worker`): the static `GET /api/csrf`, the 410 `not_found` reload answer of the routes before
  `dashboard.ui.v1` (`/api`, `/api/v2/...`) with its old-UI codes, and the `CsrfResponse` and `LegacyApiError` types.
  Any `/api` path outside `/api/v1` is NOT_FOUND, as the removed comment planned, instead of falling through to the
  single-page fallback.
- Mail Hero (`mail-hero/cloudflare`): the 410 `reload_required` answer of `/api/v1/*`, the static `GET /api/csrf` and
  its maintenance special case. Both are NOT_FOUND.
- Mailsort (`mailsort/worker`): the owner route that answered `mailsort.ui.v1` paths with 410 RELOAD_REQUIRED; the
  shared front door answers them NOT_FOUND. RELOAD_REQUIRED stays for the retired v2 methods. Its `GET /api/csrf`
  belongs to the shared front door (Watch and Recall too), was never in the dated table, and stays.
- Todofy gateway: the 410 `reload_required` routes, the static `GET /api/csrf`, their metric route labels (they count
  as `/api/other` now) and the `owner_api` stubs of the test harnesses. Those paths are NOT_FOUND.
- Todofy core: the `owner_api` RPC, the route layer of `runtime/api.py` (the readers that `owner_ui` uses stay), the
  coordinator's `reconcile`, `recompute` and `event` wrappers, and `metrics.daily`.
- What an old client sees now: a tab still running a pre-proto UI gets each app's NOT_FOUND (404, google.rpc.Status)
  instead of the reload prompt, and a UI from before the keyless change gets 404 for its token request. Reloading
  loads the current UI, which never calls these paths.
- Tests that asserted a 410 or the static token were removed or now assert the 404. The runtime coverage test keeps
  excluding the envelope codes no route answers any more (now including `access_not_configured`). The fallen ESLint
  suppression counts were pruned (Todofy gateway's file became empty and was deleted) and the Ruff baseline recorded
  the fallen count.
- Docs: AGENTS, HANDOFF, architecture, edge-auth SPEC, Home design, Todofy's gateway contract, developer notes and
  machine OpenAPI description, the proto README and the UI IDL comments.

## Checks

- `tsc --noEmit` for Home, Mail Hero, Mailsort and the Todofy gateway, and the runtime test projects: 0 errors.
- Vitest unit suites: Home 800, Mailsort 229, Todofy gateway 126 passed. Miniflare suites: Home's API, Mailsort's
  API and the Todofy gateway's CPU file passed. Mail Hero `node --test`: 267 unit tests and the 2 workerd tests passed.
- Todofy unit pytest: everything passed but the interpreter-dependent `test_pytest_setup.py` and
  `test_backup_job.py`, which fail the same way on `main` here. The runtime marks test `test_scenarios_coverage.py`
  passed; the workerd and Pyodide runtime scenarios were not run locally.
- Ruff check and format on the changed Python files, the repository Python lint audit, Prettier and ESLint on the
  changed TypeScript and JavaScript files, and `buf format`, `buf lint` and `buf build`.

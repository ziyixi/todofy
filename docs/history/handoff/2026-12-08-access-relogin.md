# A refused page load logs in again instead of showing JSON

Branch: claude/project-thread-d5fz2b
Status: merged
Archived: 2026-12-08

## Done

- Symptom: a browser page load on an owner host (reported on Home) sometimes ended on the owner API's raw
  google.rpc.Status 401, "no valid Cloudflare Access login for the owner", instead of the app. Access's edge had
  already let the request through (without a valid login it answers its own redirect before the Worker runs), so the
  Worker's own second check (edge-auth SPEC §2) refused a token Access still honoured, and a page load got the same
  JSON as an API call. Which check refused was not logged anywhere, so the exact cause is not known yet.
- `@ziyixi/edge-auth`: a refusal now carries `detail`, the check that refused (`expired`, `audience`, `unknown_key`,
  `not_owner`, ...; SPEC §5.1). The checks and their order are unchanged. New `accessRelogin` (SPEC §5.6, decision
  #39): for a page load refused with `missing_token` or `invalid_token`, a 303 back to the same URL that expires the
  `CF_Authorization` cookie and sets a two-minute marker, so Access's edge runs its own login (silent while its team
  session is valid) and comes back with a fresh token; refused again while the marker is set, a fixed page that names
  the detail and offers retry and Access logout, without looping. API calls, prefetches and other methods keep the
  JSON answer.
- Every owner UI Worker answers a refused page load this way: Home, Fleet, Links (`/_/`), Mail Hero, Mailsort, Model
  Router, the Newsletter console, Recall, Storage, Tasks, Todofy and Watch. Personal MCP has no pages. The private
  app is not part of this change.
- Home's one refused-request log line also names the detail.

## Checks

- Unit tests: edge-auth (each detail and their order; the re-login's page-load test, redirect, cookies, same-host
  Location, second-refusal page and escaping), Home's HTTP tests (a refused page load redirects once, then the page; an
  API call keeps the JSON), the adjusted Mailsort and Personal MCP auth assertions; every consumer's checks in CI.
- After release: a normal page load and the API still work on the apps; a page load without any login still gets
  Access's own login page (the edge answers before the Worker).

## Not verified

- The re-login itself runs only when Access lets through a token the Worker refuses, which cannot be produced on
  demand: the follow-up `handoff/access-relogin-acceptance.md` tracks the first real one.

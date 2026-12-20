Branch: fix/edge-auth-concurrent-jwks
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: edge-auth

## Root Cause

- `createAccessVerifier()` in `packages/edge-auth/src/access.ts` stored in-flight `/cdn-cgi/access/certs` `fetch()` promises in an isolate-scoped `inflight` `Map` so concurrent requests could share one fetch.
- Under Cloudflare Workers (`workerd`, `compatibility_date = "2026-09-08"`, which enables `handle_cross_request_promise_resolution`), if the initiating request ends before the certs fetch settles (for example, an aborted navigation or speculative prefetch), `workerd` drops that promise so it never settles—`.finally(() => inflight.delete(issuer))` never runs, leaving the dead promise stuck in `inflight` for the entire lifetime of that isolate.
- Every subsequent request hitting that isolate received `Error: This promise was created by a request that has since ended, so it can never settle...`, which `verify()` caught and mapped to `{ ok: false, failure: 'invalid_token' }` with `detail: undefined`. On page loads, `accessRelogin()` therefore sent a 303 redirect and then rendered `需要重新登录 · 原因：未知原因`, even after `/cdn-cgi/access/logout`.

## Done

- Removed cross-request `inflight` promise sharing from `packages/edge-auth/src/access.ts`; each cache miss now fetches certs in its own request I/O context and caches only the resolved `KeySet` (`fetchedAt` + `Map<string, CryptoKey>`), cancelling non-200 response bodies and avoiding stale overwrites.
- Updated `packages/edge-auth/SPEC.md` and `packages/edge-auth/test/access.test.ts`.
- Added a real `workerd` regression test in `dashboard/worker/test/runtime/api.test.ts` reproducing an ended initiating request on a cold JWKS cache and verifying subsequent requests succeed and warm the cache.

## Verification

- Local Bazel: `//packages/edge-auth/...`, `//dashboard/worker/test:runtime_api_test`, `//dashboard/worker:lint`, `//dashboard/worker:typecheck`, `//tools/handoff:all`.

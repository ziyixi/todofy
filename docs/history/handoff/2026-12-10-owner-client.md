# Shared owner API client for the web UIs (packages/owner-client)

Branch: claude/project-thread-b2kqyz
Status: merged
Archived: 2026-12-10

## Done

- `packages/owner-client` (`@ziyixi/owner-client`): the browser side of every app's own UI API that four web UIs had
  copied. `sameOriginSend` (same-origin, Access cookie, `redirect: 'error'`, JSON mutations with `X-CSRF-Token: 1`, an
  optional `onResponse` hook), `ApiError` (status, reason, `transient`, an optional detail), `toApiError` and
  `withApiErrors` with each app's own copy (`ErrorCopy`: messages by reason, and a detail read from the failed Status),
  `errorMessage`, `newRequestId`, `listAll` and `withRetry`.
- Mailsort, Recall, Links and Watch use it. Each `api.ts` keeps its own reasons and copy and its exported names, so the
  views and their tests are unchanged; Links and Watch read the current record an ETAG_MISMATCH carries through
  `conflictLink` / `conflictWatch` (the error's `detail`, formerly `link` / `watch`).
- `web_package` gains `kits`: each named package is copied next to the app (`:<kit>_bundle_link`), so the
  `@ziyixi/proto` it imports is the app's own; the bundle, the type check and the lint see it. Unit tests get the same
  through a `workspace_link` in the `src__api` library's data.
- The four `no-external` tests now require no shipped source to call fetch and `api.ts` to use `sameOriginSend`.

Deviation from the review doc: a package of its own, not a `ui-shell/owner-client` subpath. `ui-shell` has no proto
dependency and is linked into every web root with `npm_link_all_packages`; a subpath importing `@ziyixi/proto` would
resolve a second proto copy there.

## Evidence

- `bazel test //packages/owner-client:check //mailsort/web/... //recall/web/... //links/web/... //watch/web/...`: 35
  tests pass (lint, type check, unit tests, bundles with their budgets).
- Bundles, gzip bytes before → after: Mailsort 66,963 → 66,998, Recall 64,516 → 64,551, Links 42,233 → 42,320,
  Watch 56,002 → 56,050.
- Copy baseline: source lines in copies 4,134 → 3,870; tests 3,018 → 3,034 (the four edited `no-external` checks).
- Release: the four apps' Workers re-release (their UI assets change); no other Worker's inputs change.

## Next

Carried by the next branch's own handoff:

- Second C4 change: the plain-DOM helpers Mailsort, Recall and Watch copied (`dom.ts`, `components.ts`) as a shared
  package, and the four `finish-dist.mjs` scripts as one tool.
- The other web clients (Home, Fleet, Mail Hero, Model Router, Newsletter console, Todofy, Tasks) use their own
  transports with framework hooks; move them onto `sameOriginSend` where their shape allows.

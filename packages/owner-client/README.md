# @ziyixi/owner-client

The owner's browser transport to an app's own UI API (`<app>.ui.v*` over the shared HTTP transcoder,
[proto HTTP APIs](../../proto/README.md#http-apis)), compiled into each web UI that uses it. It is a library, not a
service.

## What it holds

- `sameOriginSend(onResponse?)`: the `HttpSend` of `createHttpClient`. Same-origin with the Access cookie,
  `cache: 'no-store'`, `redirect: 'error'` (an expired Access session is an error, not the login page's HTML), JSON
  mutations with `X-CSRF-Token: 1` (`CSRF_HEADER`); a failed fetch is `NETWORK_ERROR` with `NETWORK_MESSAGE`.
  Each request has a two-minute timeout that includes reading the response body.
  `onResponse` sees every answer first (a build check).
- `ApiError`: the HTTP status, the ErrorInfo reason (or `NETWORK_ERROR`, `BAD_REQUEST`, `BAD_RESPONSE`), the message
  to show, an optional `detail`, and `transient` (worth repeating with the same request ID).
- `toApiError(error, copy)` and `withApiErrors(client, copy)`: every failure as an ApiError. `copy.messages` holds the
  app's own words by reason (the rest show the server's LocalizedMessage); `copy.detail` reads one detail message from
  the failed Status (the current record an `ETAG_MISMATCH` carries).
- `errorMessage`, `newRequestId` (AIP-155 UUID4), `listAll` (page tokens, at most `maxPages` pages), `withRetry` (one
  repeat of a transient failure after a pause).
- `sendParts` (`@ziyixi/owner-client/parts`): a large file sent to the app's Worker in parts, each with its SHA-256
  ([worker-kit](../worker-kit/README.md) `file-parts` takes them). Each part gets up to three attempts of six minutes
  each, including time for the server's five-minute write. Books and Piano skip parts already received.

## What stays in the app

Its service client (`withApiErrors(createHttpClient(Service, sameOriginSend()), COPY)`), its copy and detail reader,
its own list helpers and the views. Nothing here retries an authorization failure or replays a request on its own.

## Users

The web UIs that name it in their `package.json`: Books, Flows, Links, Mailsort, Memory, Money, Piano, Programs, Recall,
Storage and Watch. `web_package` and `web_sources` then copy it next to the app, so `@ziyixi/proto` resolves to the
app's own proto package.

## Checks

`bazel test //packages/owner-client:check`: the type check and the unit tests (the transport against a stubbed fetch,
the error mapping, the request helpers).

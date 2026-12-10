# @ziyixi/worker-kit

The front door of an owner-app Worker whose owner API is answered by one Durable Object, compiled into each app that
uses it. It is a library, not a service: each app passes its own reason table, Status response, object, assets and
extra routes.

## What it holds

`createFrontDoor(options)` returns the Worker's fetch handler (`src/front-door.ts`, module comment for the full order):

- the app's pre-login routes (`beforeLogin`), then `GET /health`;
- the owner's login through the app's `authenticate` (edge-auth's owner-app preset): a page load that Access let
  through but the check refused gets edge-auth's re-login answer (SPEC.md §5.6); other refusals are the app's
  UNAUTHORIZED, UNAVAILABLE or ACCESS_NOT_CONFIGURED Status;
- `GET /api/csrf` (static compatibility token `1`), then the API's mixin resources outside its prefix (`api.mixins`,
  e.g. common.backup.v1's `/api/v1/backupStatus` and its `:restoreBackup` for an API on `/api/v2/`) checked and
  forwarded as the API below, then the app's owner routes (`owner`: a retired API version, an OAuth callback);
- the API prefix: CSRF and the body limit before the body is read, then the object with the request ID header and
  without the app's dropped headers; any other `/api` path is NOT_FOUND;
- `POST /__dev/clock` and `/__dev/step` for a bypassed local request when the app's `devClock` returns the object;
- the UI's static files, with hashed `/assets/` cacheable;
- the private headers (edge-auth, STRICT_CSP) on every response and one log line per refusal (request ID, status,
  reason).

`frontDoorError` builds the RpcError of a front-door reason from the app's table; `newRequestId` is the 16-hex request
ID the apps' service entrypoints use too.

## What stays in the app

Its reason table and Status response (domain, localized copy), its API prefix and body limit, which object answers
the API, its machine routes, retired-API answer and callbacks, and its Access settings (`auth.ts`, edge-auth's
owner-app preset).

## Users

Mailsort, Watch and Recall. Links, Tasks, Home and the service-only Workers answer different route shapes and keep their
own front doors.

## Checks

`bazel test //packages/worker-kit:check`: the route order, login mapping, CSRF and body checks, forwarding, the
development clock and the asset caching with synthetic owner checks, object and assets.

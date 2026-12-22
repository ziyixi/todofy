# @ziyixi/worker-kit

The shared code of an owner-app Worker whose owner API is answered by one Durable Object, compiled into each app that
uses it: its front door, the Status responses of its own refusals and the metered SQLite store its object's store
extends. It is a library, not a service: each app passes its own reason table, Status response, object, assets, extra
routes, schema and request-log columns.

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

`@ziyixi/worker-kit/status` (`src/status.ts`): `statusResponses(domain, reasons)` returns the app's `localize` (a
reason's zh-CN LocalizedMessage from its table, which the app also gives its transcoder) and `errorResponse`, the
google.rpc.Status response of a refusal the Worker writes itself (the front door's, its service entrypoint's):
ErrorInfo with the API's domain, the request ID and the LocalizedMessage, `no-store` and `nosniff`, the error's own
headers (Allow, Retry-After), no body for HEAD.

`COMMON_REASONS` holds the common.errors.v1 reasons with their code, developer message and zh-CN copy; an app's table
spreads it first, adds its own reasons and may override an entry (`NOT_FOUND`, to name what is missing).

The same module provides `cursorOf` for page tokens. The app validates its own cursor shape and supplies its own
bad-request error. `ownerResponse` returns a matched response as received, logs only the request ID, status and
reason of a refusal, and uses the app's own transcoder and reason table for an unmatched route.

`@ziyixi/worker-kit/store` (`src/store.ts`): `MeteredStore`, the base of the object's `Store`:

- the row meter: every statement through `all`, `one`, `run` and `count` runs to its end and its cursor's rows read and
  written are counted (`takeMeter`, `addMeter`: the workerd tests' row budgets); a store that also charges the rows
  elsewhere overrides `counted` (Recall's daily row budget);
- the `meta` key-value table (`getMeta`, `setMeta`, `deleteMeta`);
- the newest error codes, newest first and each once, in meta's `recent_errors` (`errors`, `pushError`; 8 kept unless
  the app says otherwise);
- the AIP-155 request log, the `requests` table: `request` answers a request ID again for the app's `requestTtlMs`
  (`rpc`, `resource`, `response`), `putRequest` logs a mutation's answer in its transaction. The column names are the
  app's (`rpc`, `response` and `at` unless it names others: Recall's are `method`, `answer` and `time_ms`).

Neither entry point loads the front door or edge-auth, so a store or reason table and its tests import only what they
use.

## What stays in the app

Its own reasons (codes, developer messages, localized copy) and API domain, its API prefix and body limit, which
object answers the API, its machine routes, retired-API answer and callbacks, and its Access settings (`auth.ts`,
edge-auth's owner-app preset). In its store: the schema and its migrations (the `meta` and `requests` tables included),
every other table, the retention (old request rows too), the backup and restore, and any budget the rows are charged
to.

## Users

Mailsort, Watch, Recall and Money, for all three parts (Watch and Money keep no recent errors). Links, Tasks, Home and the service-only
Workers answer different route shapes and keep their own front doors; their stores and error answers differ too.

## Checks

`bazel test //packages/worker-kit:check`: the route order, login mapping, CSRF and body checks, forwarding, the
development clock and the asset caching with synthetic owner checks, object and assets; the Status responses from a
synthetic reason table; the store's meter, meta, recent errors and request log under both column namings over Node's
SQLite. The apps' own suites (unit and workerd, row budgets included) cover the same code through their stores.

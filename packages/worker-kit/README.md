# @ziyixi/worker-kit

The shared code of an owner-app Worker, compiled into each app that uses it: a whole app from its proto service, the
front door under it, the Status responses of its own refusals, calls to other services within their limits and the
metered SQLite store a Durable Object's store extends. It is a library, not a service: each app passes its own reason table, Status response, object, assets, extra
routes, schema and request-log columns.

## What it holds

`@ziyixi/worker-kit/owner-service` (`src/owner-service.ts`): `ownerService({ app, domain, api, reasons, pages })` is the
Worker's fetch, and `ownerApi(Service, handlers)` its API, one function for each rpc of a proto service
([docs/service-kit.md](../../docs/service-kit.md#a-new-service)). It puts the front door below in front of both. An app
whose data one Durable Object holds passes `api: { object }` and answers there with `objectApi`.

What an app has besides, it names: `machine` answers paths of other programs, which bring their own credential, before
the login; `owner` answers paths outside the proto, such as a download, after it; `csp` replaces the pages' strict
Content-Security-Policy. `ownerApi`'s `ready` runs before every handler and throws when the app cannot answer now
(maintenance); its `refusal` turns the errors of the app's own modules into its reasons.
[Mail Hero](../../mail-hero/worker/src/owner.ts) uses all of them. Its `accessProblems(env)` names the settings that keep
every owner request from being verified, for the app's Ops status.

`@ziyixi/worker-kit/entrypoint` (`src/entrypoint.ts`): `apiEntrypoint({ ...API, object })` is the class such an app exports
to let another Worker of the account, such as the owner's assistant's ([tools/assistant](../../tools/assistant/README.md))
or the one programs call ([tools/programs](../../tools/programs/README.md)), call its API over a binding: "read" in the
binding's `props.access` opens every GET, "read-write" every method. `owner` answers the page's paths outside the API,
such as its files, as it does for `ownerService`: the same function, whose context says `bound` here, because the binding
is the credential and there is no page to prove.

`@ziyixi/worker-kit/dependency` (`src/dependency.ts`): `outbound` calls another service within the limits app.toml
declares, `within` limits one call of a binding that takes no signal, and `limited` every method of one (`outbound`, and
the `fetch` of a `limited` binding, the body of the answer too). `limitedBucket` gives each call of a backup's bucket
half a minute, and `limitedD1` (`@ziyixi/worker-kit/d1`) is a database whose statements and batches all have the limit.
`ownerApi` answers their `DependencyTimeout` as UNAVAILABLE.

`@ziyixi/worker-kit/file-parts` (`src/file-parts.ts`): the owner's files, which a page sends in parts with their SHA-256
and a private bucket keeps a part an object. `putPart` checks a part, and that it comes from the page or over a binding, and puts it into the bucket between two calls to the
app's object (what the part must be, and that it is here now); `pouredParts` answers the parts one right after the other;
`deleteUnder` deletes what lies under a prefix a page of objects at a time. The app keeps its paths, its keys' prefix, its
part size and which file may be written or read. [Books](../../books/worker/src/files.ts) and
[Piano](../../piano/worker/src/files.ts) use it.

`@ziyixi/worker-kit/request` (`src/request.ts`): what every handler asks of a request alike, with the common refusals: the
IDs in a resource name (`namedIds`), the fields an `update_mask` names (`namedFields`) and a day of the calendar
(`dayStart`).

`@ziyixi/worker-kit/public-url` (`src/public-url.ts`): `publicUrl` and `publicRedirect` say which address an app may ask
for a stranger's page or file, and where its redirects may lead: a public host name over `https:` (or `http:` where the
caller allows it), never one of the owner's own.

`@ziyixi/worker-kit/task-input` (`src/task-input.ts`): what an app gives a task it creates from text it does not trust.
`inertMarkdown` writes the text as Markdown that makes no link, `cut` and `cutEscaped` shorten it without half a character
or half an escape, and `uuid5` names the request after its source, so a repeat is the same one. Tasks and Flows use it.

`createFrontDoor(options)` returns the Worker's fetch handler (`src/front-door.ts`, module comment for the full order):

- the app's pre-login routes (`beforeLogin`), then `GET /health`;
- the owner's login through the app's `authenticate` (edge-auth's owner-app preset): a page load that Access let
  through but the check refused gets edge-auth's re-login answer (SPEC.md §5.6); other refusals are the app's
  UNAUTHORIZED, UNAVAILABLE or ACCESS_NOT_CONFIGURED Status;
- the API's mixin resources outside its prefix (`api.mixins`,
  e.g. common.backup.v1's `/api/v1/backupStatus` and its `:restoreBackup` for an API on `/api/v2/`) checked and
  forwarded as the API below, then the app's owner routes (`owner`: a retired API version, an OAuth callback);
- the API prefix: CSRF and the body limit before the body is read, then the object with the request ID header and
  without the app's dropped headers; or the Worker's own answer (`api.answer`), which refuses an unknown path and a wrong
  method first, checks CSRF next, and reads a body up to its limit only; any other `/api` path is NOT_FOUND;
- `POST /__dev/clock` and `/__dev/step` for a bypassed local request when the app's `devClock` returns the object;
- the UI's static files, with hashed `/assets/` cacheable;
- the private headers (edge-auth, STRICT_CSP or the app's `csp`; a route of the app may answer with a `cacheControl` of
  its own) on every response and one log line per refusal (request ID, status,
  reason, and which check refused a login).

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
- the `meta` key-value table (`getMeta`, `setMeta`, `deleteMeta`), and `upgradeSchema`, which runs the statements of each
  version of the app's schema once and notes the version there;
- `putRow`: a whole row written over the one with its key;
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

`owner-service`: Home (two services in one `api` list), Mail Hero, Todofy's gateway, Money, Books, Piano, Programs,
Memory, Flows, the Newsletter console and the component library's site. The front door directly: Mailsort, Watch and
Recall. The store: Mailsort, Watch, Recall, Money, Books, Piano, Programs, Memory and Flows (only Mailsort and Recall keep
recent errors). Links, Tasks, Fleet, Model Router, Storage, Personal MCP and the Workers without a page of the owner's
answer different route shapes and keep their own front doors; their stores and error answers differ too, as does Home's
store.

## Checks

`bazel test //packages/worker-kit:check`: the route order, login mapping, CSRF and body checks, forwarding, the
development clock and the asset caching with synthetic owner checks, object and assets; the Status responses from a
synthetic reason table; a file's parts over a synthetic bucket; the store's meter, meta, schema versions, recent errors and
request log under both column namings over Node's SQLite. The apps' own suites (unit and workerd, row budgets included)
cover the same code through their stores.

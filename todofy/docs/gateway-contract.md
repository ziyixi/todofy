# Gateway contract: `todofy` ↔ `todofy-core`

The TypeScript gateway owns HTTP/authentication/assets and cron. The private TypeScript Worker hosts `TodofyCore`, the
single ledger writer. Model invocation goes through Model Router; task creation belongs to Tasks. Current public
messages/routes are defined in root proto; this document describes the internal boundary and behavior around it.

## 1. Ownership and configuration

| Gateway `todofy` | Core `todofy-core` |
| --- | --- |
| Owner/hooks hosts, Access, CSRF, machine credentials, assets, cron | No public routes; one SQLite-backed `TodofyCore`, instance `inbox-v1` |
| `COORDINATOR`, `ASSETS`, Analytics Engine; Personal MCP's and a private application's relays (`NEWSLETTER_NOTES`, `NEWSLETTER_ARCHIVE`), Home's app switcher (`SHELL`) | D1 `DB`, private backup R2, Analytics Engine; Model Router, Storage's second copy (`BACKUP_COPIES`), a private application (`NOTES_ARCHIVE`) |
| Owner identity and machine credential digests | No provider key or task-service credential |
| No D1 access | All ledger/model/scheduling work |

The production configs are `gateway/wrangler.toml` and `wrangler.toml`. Read actual variable/binding lists there;
there is no second configuration table here. Root workspace locks own dependencies. Bazel bundles both TypeScript
Workers with the UI.

`BUILD_SHA` and maintenance settings reach both Workers through the existing deploy wrapper. The core also receives
processing pause. Provider secrets remain only in Router. The gateway never binds or queries D1.

## 2. Public routing and authentication

Unknown hosts and paths return 404 without a DO call. Hosts are matched lowercase, owner host first. A body rejected
from its headers is cancelled; a body forwarded to the core/assets is not consumed twice.

Every call of the core ends within a limit (`gateway/worker/src/coordinator.ts`): 60 s, and 210 s where a report may be
computed for the request. The relays to Personal MCP (10 s) and the notes application (110 s) have the limits `app.toml`
declares. A call that fails or does not answer in time is `unavailable` (503), which Mail Hero and the newsletter repeat.

### 2.1 Hooks hosts

- `GET /health` reports the gateway build without calling the DO.
- `POST /hooks/mail` checks configured Bearer digest, credential, maintenance, JSON media type and declared size,
  then forwards the unread stream to `ingest`. The core enforces the actual 1 MiB limit, including chunked bodies.
- `GET /api/summary` and `/api/recommendation` validate Basic authentication before `newsletter`.
- `GET /api/newsletter/feedback` and `PUT /api/newsletter/editions/{issue_date}` validate the same Basic credential,
  then relay to Personal MCP's `NewsletterBridge` (`NEWSLETTER_NOTES`), never to the core: the owner's feedback for
  the newsletter's next selection, and a delivered edition's headlines (JSON, at most 64 KiB, the path's date wins).
  Personal MCP keeps and validates both; its `invalid_input` is 400 `invalid_request`, any other failure 503.
- `GET /api/newsletter/context` is the same relay for the newsletter's reminders: the tasks of today and the two weeks
  after it that have a time or a real deadline, what is planned for today, what the owner settled about reminders, and,
  while Claude is away, what the owner is missing now (`personal-mcp/worker/src/newsletter-context.ts`). It carries task titles, so the gateway never logs it; a source
  Personal MCP cannot read is named in `unavailable`, and a failed call is 503.
- `POST /api/newsletter/archive` validates the same Basic credential, then relays one archive copy (notes.v1
  `ArchiveDocumentRequest`, JSON, at most 9 MiB) to the notes application's `ArchiveDocument`
  (`NEWSLETTER_ARCHIVE`, source `newsletter`), never to the core. The notes application validates every field; its
  `invalid_input` is 400 `invalid_request`, its `daily_limit` 429 `rate_limited` with a retry time at the next UTC
  midnight, any other failure 503. The body is never logged.
- Other methods/paths return 404. Hooks hosts must not redirect to owner Access.

Bearer uses the configured current/optional previous SHA-256 digests. Basic uses its comma-separated digest set.
Comparisons are constant-time; correct credentials never touch failure counters. A failed Basic check calls
`newsletter_auth_failure`: at most twenty failures are counted per UTC hour, then 429 with the next-hour retry time.
The gateway remembers that locked hour per isolate. Dependency failure while counting is 503; successful callers
cannot be locked out by failed attempts from someone else.

Machine errors use the existing `{error:{code,message,request_id}}` envelope and no-store JSON headers. Successful
core JSON is passed through byte-for-byte. Expected statuses and schemas are in `api/machine-api-v1.openapi.yaml`.

### 2.2 Owner host

The owner host is the service kit's `ownerService` (`gateway/worker/src/owner.ts`): it answers `GET /health` without a
login, as in every app, and verifies Access for assets and API requests before the shared transcoder serves
`todofy.ui.v1`. Before any mutation body is read, it checks exact Origin, a nonempty bounded `X-CSRF-Token` and JSON media
type, then maintenance. Clients send `X-CSRF-Token: 1`; no signing secret or CSRF cookie exists.

Todofy's [edge-auth policy](../../packages/edge-auth/SPEC.md) uses ASCII case-insensitive owner/aliases, sixty-second
`nbf` leeway, header or last `CF_Authorization` cookie, ten-minute JWKS cache and bounded unknown-key refresh, like every
owner app. Local bypass requires an explicit local flag on the loopback and does not bypass a real Cloudflare request.
Shared verification and private-header rules are owned by that package; they are not reimplemented here.

Owner errors use `google.rpc.Status` with reason, request identity and localized message. Unknown API paths return
404 and known paths with the wrong method return 405. Unexpected core code/codec failures are INTERNAL; dependency
failures are UNAVAILABLE. Retry requires the original request identity where the method declares one.

All owner responses carry the private headers/CSP. Only successful non-HTML hashed assets under `/assets/` get the
long private immutable cache policy; SPA HTML and missing assets keep no-store.

### 2.3 Compatibility

The owner routes before todofy.ui.v1, the static `/api/csrf` reply and the core's old `owner_api` were removed on
2026-12-11, after their dated window ([history](../../docs/history.md#owner-api-compatibility)); those paths are
unknown API paths (404).

`/task/<id>` redirects a valid task identifier to the configured Tasks URL without a DO call. The private Mail API
has no public host route; its binding/access is described in [mail-api.md](mail-api.md).

## 3. Internal RPC

`gateway/worker/src/coordinator.ts` and `worker/src/runtime/coordinator.ts` are the concrete pair. The gateway obtains
`COORDINATOR.getByName("inbox-v1")`. Client credential/cookie/owner headers are not forwarded; canonical owner identity
is an argument produced by gateway authentication. The object's normal `fetch` returns 404.

Expected failures are returned as plain result objects across RPC. A machine
`CoreResult` is:

```text
{status, body: string|null, error: {code,message}|null, retry_after: int|null}
```

A successful body is the core's serialized JSON, a 204 has no body, and the gateway builds error envelopes with its
own request ID. A failed RPC call itself becomes UNAVAILABLE. Logs contain identifiers, status and safe reason/type,
never credential, subject, body or model content.

| Method | Responsibility |
| --- | --- |
| `ingest(idempotency_key, unread_body)` | Validate/store a frozen Mail Hero event; 204 for accepted/identical bytes, 409 for identity conflict |
| `wake()` | Run the alarm loop from cron; exceptions fail the scheduled invocation |
| `newsletter(kind, query)` | Serve valid precomputed data or bounded on-demand computation; maintain existing report budgets |
| `newsletter_auth_failure()` | Count failed Basic credentials and return 401/429 |
| `owner_ui(owner, method, request_json, cursor_json)` | Strictly decode and execute one current owner RPC |
| `setup()` | Content-free configured facts for owner integration status |
| `mail(method, request_json)` | One private `todofy.mail.v1` request |
| `ops_status`, `ops_set_guard`, `ops_canary_result` | Content-free ops-v1 status/guard/canary contract |
| `ops_run_op(input_json)`, `ops_get_op_run(run_id)` | ops.catalog.v1 runs (`retry_stuck_events`, `pause_processing`); the core keeps the run ledger and the pause in its own SQLite |

`owner_ui` returns wire JSON in `{ok,next_cursor}` or `{error,detail,retry_after}`. The gateway passes successful bytes
through except list pages, where it adds the opaque page token. Page tokens are bound to the original filters.
Owner mutations use their existing etag/request-ID receipts. Maintenance and a backup's ledger hold refuse writes
without bypassing those rules. Until recovery completes, the core refuses ingestion, report calls, login counters
and owner or Mail requests with their existing unavailable responses. Home reports maintenance and can still set
the guard. Only recovery work runs on the alarm.

Mail returns `{ok:wire_json}` or `{error,retry_after}`. The access of the caller's binding (`read`, `triage` or
`read-write`) is checked before body parsing. Tasks creates its own deterministic task, then marks mail converted;
Todofy performs no task write.

Ops returns `{ok:value}` or its bounded contract error (getOpRun also `not_found`). Home uses only its same-account
binding. Guarding optional backup/retention/metrics work does not stop ingestion, summaries, canaries or report
processing. The protocol and producer-specific signals are in [ops-v1](../../contracts/ops-v1/README.md); the
operation runs in its [adapter reference](../../contracts/ops-v1/IMPLEMENTATION.md) (section 3).

Only the gateway binds `TodofyCore`. The gateway's TypeScript interface is kept in step with `TodofyCore` and
exercised by real paired runtime tests. `ops_status` waits at most 5 s for D1, so a silent database is reported to Home
instead of keeping it waiting.

## 4. Storage and lifecycle

One coordinator writes each D1 ledger. Two coordinators against the same database would treat each other's in-flight
work as interrupted and could repeat calls. Maintain this invariant during restore, revert and replacement.

Mail ingestion freezes event identity/bytes; retries do not reinterpret them. Summaries remain until the owner
explicitly deletes them. Converted/deleted mail leaves its event ledger for deduplication. A crash recovers an
interrupted summary according to the existing bounded state machine, not a blind external side-effect replay.

The core waits 30 s for an answer of D1, so that a silent database does not hold the alarm that does all the work. A
write it gave up on may be stored all the same, even later, and so may one that ended with an error. The core treats
both as unknown:

- A delivery is answered 503 and Mail Hero sends it again. The same `event_id` is the same mail, and the second delivery
  starts the work also when the first one was stored.
- A step of a summary changes only the row version it read. A step that arrives after the mail moved on changes nothing.
- The model is asked only after D1 has confirmed the start of the summary. A start without a confirmation is D1's fault
  and not the mail's: it does not count as one of the three crashes after which a mail is given up.
- Once the model has answered, its answer is paid for. The core keeps it in its own storage until D1 has it
  (`worker/src/runtime/ending.ts`), so neither an error or a silence of D1 nor a crash asks the model again.

It tries to store a kept answer after 1, 2, 4 and then every 8 minutes, and the next mail waits meanwhile. It stops at
the tenth try, after about an hour, or at the third when D1 rejects the statement itself (a value that is too big, a
broken constraint). The mail is then `failed_summary` with `processing_interrupted_limit`, which Home and the owner's
page show, and the next one goes on. While D1 takes no write at all the core keeps the answer and goes on trying.

`todofy/faults/service.fault.test.ts` lets D1 store each of these writes and stay silent, or fail, or reject them.

The coordinator restores the private R2 backup automatically into an empty D1. Provider keys and object-local
state remain outside that backup. A binding replacement is separate owner work under maintenance.
See [setup/recovery](cloudflare-setup.md#7-backups-and-restore).

## 5. Publication and migration history

Only Actions publishes a checked source. It stages the compiled archive, runs hostname guards, applies D1 migrations,
deploys core before gateway and performs provider/machine/Access checks. The matching main reconcile is required.
A core change must serve the previous gateway until the new gateway is live; a breaking internal method removal
needs a compatible staged release. See [CI/CD](ci-cd.md).

Published DO migration tags are storage history. Core `v2` renamed `TodofyCoordinator` to `TodofyCore`; gateway `v2`
deleted its retired coordinator. Keep those tags on reverts and do not restore an old coordinator export. A fresh
account's complete migration path is a separate rebuild exercise; local dry-run does not prove provider acceptance.

## 6. Tests and local development

```sh
bazel test //todofy:check
bazel test //todofy/tests/runtime:runtime_tests --local_test_jobs=1
bazel test //todofy/gateway:check
```

The original paired workerd scenarios exercise the real core and gateway, the Mail entrypoint, local D1/DO, alarms,
routing, Access, stream limits, crash recovery and assets. They use declared Node/workerd/UI inputs and synthetic
upstreams.
A skipped runtime case fails its target. Production responses remain pre-encoded to avoid decoding large reports or
legacy text again.

Interactive local development keeps the original local-only configs and host pinning described in
[developer notes](dev-notes.md). It does not publish production configuration.

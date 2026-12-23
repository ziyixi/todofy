# Newsletter UI v1

`newsletter.ui.v1` is Newsletter's owner read API: everything the Newsletter console shows (issues with their full
content, runs and their failures, model calls, sources and the content configuration, deliveries, and the state of
the archive in the owner's notes). Source: [`proto/newsletter/ui/v1/`](../../proto/newsletter/ui/v1/newsletter_ui_service.proto);
the generated Python and TypeScript types are the contract on every side, with no hand-written DTOs. Newsletter owns
it. It is read-only: no method writes, runs, sends, retries or syncs anything.

Status: Newsletter answers every method on its console listener
([`newsletter/docs/console.md`](../../newsletter/docs/console.md)), and `fixtures/` holds its golden answers. The
console Worker ([`newsletter-console/`](../../newsletter-console/README.md), on `news.<zone>`) routes it behind the
owner's Access login and forwards every read to that listener; its UI shows the overview, the issues (each readable
as rendered from its body, as the frozen email and as plain text), the runs, the sources, the model usage and the
archive. Bazel dependencies connect the IDL to both Newsletter's image and the console.

| Side | What it does |
| --- | --- |
| Newsletter (`newsletter/`, Python) | Answers every method from one short read-only snapshot of its SQLite database and content configuration, on a listener of its own that routes and strictly decodes requests with the generated `HTTP_BINDINGS`; writes every answer with the generated Python codec |
| Console Worker | Authenticates the owner, admits `GET` and `HEAD`, routes with the shared transcoder, forwards the request to Newsletter and passes the answer through unchanged as `PreEncoded` |
| Console UI | Calls the API with the shared client and reads every answer leniently |

## The record

Newsletter's SQLite database is authoritative for every answer. The documents in the owner's notes are an archive of it:
its consumer (`newsletter/src/newsletter/notes_archive.py`) sends each issue and material after the fact, and nothing is
read back, so an edit made in the notes does not return. The archive's state in these answers is what the consumer
recorded when a copy was acknowledged or failed; answering never calls the notes application. The console takes
no lock of the engine and registers no deployment activity, so its reads stay available while a stop has closed the
engine's admission.

## Transport and authentication

The console has one owner Access application, `newsletter-console`, gating the console's host and
`/api/newsletter/v1/*` on the data-plane tunnel host (`platform_services_host` in `config/cloud.toml`). Both use the
shared owner policies and identity providers, so one owner login, and one audience, covers both.

1. The browser reaches the console Worker through that application. The Worker verifies the owner's assertion with
   `packages/edge-auth` (signature, issuer, the console's audience, lifetime, the owner's address) before anything
   else.
2. The Worker forwards an admitted request to `https://<platform services host>/api/newsletter/v1/<rest>`, always as a
   `GET` (it answers a `HEAD` from that without the body): the binding's `/api/v1/` becomes `/api/newsletter/v1/`, and
   the query string is kept. The only credential it sends is the assertion it has just verified, in the
   `cf-access-token` header, which Access reads for requests that are not a browser's. It never stores, logs or echoes
   it. Redirects are not followed, and a request that takes longer than 15 seconds is abandoned.
3. Access admits that path only with an assertion of the same application, and the tunnel's rule for the path
   requires that application's audience as well.
4. Newsletter verifies the assertion again before it reads anything, with the check the Codex gateway shares
   (`packages/py-access`, PyJWT): RS256,
   a non-empty key ID, the team's Access certificates, the exact issuer, the console's audience (baked into the
   image at build time from `config/resources.toml`), expiry, issue and not-before times with a small leeway, a size
   cap, and an identity assertion with an email (a service token's assertion is refused). It does not compare the
   email: Access's owner policy decides who may log in, and Newsletter keeps no personal value; the signature,
   issuer and audience checks are defence in depth.

There is no service token and no stored credential: the console works with the owner's own login and stops when
that login expires.

## Wire

- Methods: `google.api.http` bindings under `/api/v1/`, all `GET`. A list is one page: `page_token` is reserved and
  must be empty. `ListEditions` answers one calendar month of issue dates (Fleet's `ListNodes` precedent) and names the
  nearest earlier and later months with records; `ListRuns` answers every run, which the console draws on one time
  axis. Issue dates and months are counted in the service's time zone (`Overview.time_zone`).
- Query parameters are integers and strings only, the kinds Newsletter's Python decoder reads: a month is `YYYY-MM`,
  and the usage range is `first_issue_date` and `last_issue_date` (`YYYY-MM-DD`, each open when it is left out).
- JSON is the wire JSON profile ([`proto/README.md`](../../proto/README.md#wire-json-profile)). Every output field
  is `OUTPUT_ONLY` and written only when it has a value; Newsletter never writes `null`. Newsletter writes each
  answer with the codec's `to_wire` and compact `json.dumps(..., ensure_ascii=False, separators=(",", ":"))`, which
  are the bytes TypeScript's `toWire` and `JSON.stringify` write for the same message (its doubles are whole numbers
  or seconds to the millisecond, which both languages spell alike), so the Worker passes them through without
  parsing them.
- What the Worker answers: Newsletter's `200` with `application/json`, read under a streamed 2 MiB cap, unchanged;
  Newsletter's `404` as `NOT_FOUND` and `400` as `BAD_REQUEST`; anything else (a redirect, Access refusing, a `5xx`, a
  timeout, another content type, a larger body) as `UNAVAILABLE`, which a client may repeat, as for any failed
  dependency ([`proto/README.md`](../../proto/README.md#http-apis)). Its own authentication, configuration and
  transcoder answer `UNAUTHORIZED`, `NOT_CONFIGURED`, `METHOD_NOT_ALLOWED`, `BAD_REQUEST` and `INTERNAL`. It never
  copies Newsletter's body into an error. Every answer is `no-store`; nothing is cached at the edge.

## Bounds

| Where | Bound |
| --- | --- |
| `Overview.days` | The last 14 issue dates up to today, newest first |
| `SummarizeRecentDays` | The runs of `Overview.days`, at most 14: the list view with `nodes`, `funnel` and `stories` without their reasons |
| `ListRuns` | Every run in the list view, the newest 1000 at most (0 means 1000) |
| `ListEditions` | One month, at most 64 (0 means 64) |
| `EditionSection` in `ListEditions` | Its opening paragraph only, with its first reference, how many there are, and its chart |
| `ListModelCalls` | One run, at most 200 |
| `ModelCall.reported_models`, `ModelCall.router_requests` | 4 each |
| `RunNode.items` | 64 over the whole run |
| `Run.funnel` | One row per discovery direction of the run's graph |
| `Run.consensus_leads` | 3 (the candidates node offers at most three) |
| `Run.must_know_candidates` | 5 per discovery direction of the run's graph (each hands off at most five candidates) |
| `ReferenceCheck.events` | 30; `source_urls` 2 each |
| `SummarizeModelUsage` | `totals` and `nodes` over the asked range; `days` over every recorded issue date |
| `SourceCatalog.config_history` | 10 revisions |
| `FeedSource.recent` | The latest 7 scheduled runs |
| `ArchiveStatus.issues` | 800, newest first |
| `ArchiveStatus.material_days` | The last 60 days with materials |
| `ArchiveStatus.failed_materials` | 50, oldest first |
| An answer through the Worker | 2 MiB |

## Rules that keep the console consistent

- **Budgets.** A node's budget is always the one its run froze when it started (`params.timeout_seconds` of the run's
  frozen graph), never today's configuration. It bounds each attempt: a mapped node's items (directions, stories) run
  one after another, or up to 12 together in a batch run, each under the whole budget, so a client compares the longest
  item with it, never the node's span.
- **What stopped a run** (`RunFailure`). The earliest failed or unknown attempt of a node whose failure stops the run,
  else the first degraded node, else the run's own stop code. `timeout` is `NODE_BUDGET`; `interrupted` is
  `RUN_DEADLINE` when the attempt ended at or after the run's deadline, else `INTERRUPTED`; the run's
  `workflow_deadline` is `RUN_DEADLINE` too; `authentication`, `rate_limit`, `unavailable` and `invalid_output` are
  `MODEL_ERROR`; `no_findings` is `NO_FINDINGS`; the run's `no_publishable_content` is `NOTHING_PUBLISHABLE` and
  `workflow_storage` is `STORAGE`. A timed-out attempt may run past its budget by up to about 30 seconds while its
  model conversation closes.
- **Archived copy** (`ArchiveCopy.State`). `WAITING` until the consumer has sent it; `RETRYING` when the last attempt
  failed, whatever was stored before; `REMOVED` when the owner deleted the document, which is not made again;
  `OUTDATED` when the record's fingerprint, the consumer's own, is no longer the one the copy was made from; else
  `STORED`. An archive that is off gives an edition no `archive` at all.
- **Edition kind.** From Newsletter's own records, the first rule that applies: a fixture is 测试, an edition sent as a
  correction is 修订, an edition of any run but its issue date's scheduled run is 测试, and the rest are 日常. The archived
  document's type follows the same rules (it also files the editions from before the journal began as 测试), so the two
  agree for every edition created after it began.
- **Model usage.** `Overview.week_usage` is `SummarizeModelUsage`'s `totals` for the 7 consecutive calendar dates ending
  with the newest issue date that has a run. `days` does not change with the range, so one answer draws the whole time
  axis and the part of it that is read. An edition's `usage` is the summary
  frozen into its email, which has calls, tokens and completeness but no failure, partial or cost counts.
- **Shared with Fleet and Home.** The unknown-record counts use the monitoring snapshot's predicates, the latest
  delivery (`Overview.latest_delivery`) its query, the drain state the deployment gate's rows, and the queued and
  in-flight counts (`ServiceState.queued_count`, `inflight_count`, Fleet's 排队 and 进行中) the gate's own predicates, so
  the numbers agree with Fleet. `queued_run_count` and `running_run_count` count collection runs only and are not
  Fleet's numbers. `ConfigState` carries the fields of Fleet's configuration observation, read by the same Newsletter helper
  as the monitoring status, and its `state` is Fleet's rule (`configState`) evaluated when the view was read.
- **The first page.** `Overview.latest_run` is the newest run of the daily schedule (a later manual or replayed run does
  not take its place), `latest_edition` the newest daily edition, and each strip day that date's scheduled run, or else
  its newest run. `SummarizeRecentDays` answers those same runs, so a chart over the days and the strip agree.
- **Never shown as live state.** The legacy packet projection, a run body's per-direction states and an edition
  body's queue fields, which the daily workflow no longer updates.
- **Not recorded is not zero.** Model calls recorded before this API lack their purpose, times, Router requests,
  reported models, cost and failure; feed runs before it lack per-source counts; runs before the funnel was kept lack `DirectionFunnel.opened_count`, `dropped_count` and `thread_count`
  (and runs whose feeds gave every direction every lead, `seed_count`). Those fields are absent, and a client says 上线前未记录 instead of showing zero.
- **The funnel and the reference.** A direction's counts follow the run's own candidate IDs from its feeds artifact
  through discovery, the pool, the selected tasks and the publication's coverage; a task or story counts for every
  direction whose candidate it cites. A reference event's stage is the furthest stage a strong match reached
  (a cited source, or shared English words naming two of its linked entities), with the matched title in `match`;
  words alone can match another event of the same actors. Only weak matches are `UNCERTAIN`, none `UNSEEN`, and an
  unreadable reference is `UNAVAILABLE` with no events: nothing here claims that the run missed nothing.
- **Delivery.** `PROVIDER_ACCEPTED` means the mail provider accepted the mail, not that it reached an inbox. An
  `UNKNOWN` delivery is checked against the actual mail first; it is never sent again under another request key.

## Untrusted text and privacy

Model output, feed metadata, references and the email's HTML are third-party or model-written. A client shows them
as text, links only `http` and `https` URLs (outside any frame, `noopener noreferrer`), never fetches them, and
shows the email's HTML only in an isolated frame with no scripts and no network. `Edition.personal_digest` and
`EditionRendering` hold the owner's private Todofy items: only the owner sees them (the console labels the section
仅你可见), and whether the archive takes them stays Newsletter's own setting (`archive_included`). Model calls
name the Router's requests (`requests/<id>`) and conversations, never their content. No side logs content or the
assertion: logs carry request IDs, method names, status classes and durations, or an error's class and reference.

## Checks and changes

`bazel test //proto:check //newsletter:check //newsletter-console:check` covers the shared codec and consumer
contracts. CI selects affected leaves from these roots; baseline compatibility also runs the wire-profile rules.

`fixtures/` holds the answers Newsletter's reader writes for a synthetic database
(`newsletter/tests/support/console_world.py`; `newsletter/scripts/console_fixtures.py` checks them and `--update` rewrites
them), with no trailing newline. `newsletter/tests/test_console_contract.py` and `proto/test/newsletter-ui.test.ts` read
each back with the Python and the TypeScript codec and write it again byte for byte.

Changes are additive: a new field, method or enum value. Enums are open, so a client keeps a default branch and
shows a code it does not know as it is. Anything incompatible is `newsletter.ui.v2`.

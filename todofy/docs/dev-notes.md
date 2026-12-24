# Todofy developer notes

Todofy is a TypeScript gateway plus a private TypeScript Durable Object (`todofy-core`). It owns mail/summary/report data, not Tasks'
planning or task creation. Read the [gateway contract](gateway-contract.md), [Mail API](mail-api.md) and root proto
before changing a boundary.

## 1. Build and test

```sh
bazel test //todofy:check
bazel build //todofy
bazel test //todofy/tests/runtime:runtime_tests --local_test_jobs=1
bazel test //todofy/tests/runtime:core_test
bazel test //todofy/faults:check
```

Both Workers are the [service kit](../../docs/service-kit.md)'s macros: the core is the app's own (`worker_app` in
`BUILD.bazel`), the gateway its second (`worker_part` in `gateway/BUILD.bazel`). `faults/` runs the core's release bundle
while D1, R2, the Model Router, Storage or the notes application fails; `gateway/faults/` runs both bundles together, as
the internet and Home reach them, while D1, Access, Home, Personal MCP or the notes application is silent. The older
scenarios of both Workers in `tests/runtime` are Python.

Bazel declares the compiled UI, fixed Node/workerd and synthetic upstreams. The scenario files share
three targets by the servers they use (`tests/runtime/BUILD.bazel`); a file runs whole and in its original order, and a
shared server's D1, R2 and object are reset between files (`tests/runtime/conftest.py`). Collection/runtime skips fail the target; native
JUnit is the result record.

For raw-source interactive work, use the root workspace locks and thin `node proto/tools/ensure.mjs` materializer.
Keep local bindings and `.dev.vars`; D1 commands explicitly use `--local`. The gateway is primary when running the
original paired dev server: it owns the port, host routing, assets and cron. Core vars come from its own config,
not primary-only CLI overrides. Never publish a production config from this development loop.

For the interactive paired local server, from `todofy/` after raw-source materialization:

```sh
pnpm exec wrangler dev -c gateway/wrangler.toml -c wrangler.toml \
  --port 8787 --local-upstream localhost:8787 \
  --var PUBLIC_HOST:localhost --var TODOFY_HOOKS_HOSTS:todofy-hooks.localhost \
  --var BUILD_SHA:dev --var DEV_AUTH_BYPASS:true
```

The local login bypass holds on the loopback only, so open <http://localhost:8787>.

## 2. Source map

| Directory/module | Responsibility |
| --- | --- |
| `gateway/worker/src/` | Host routing, the owner app on the kit's `ownerService` (`owner.ts`, `ui.ts`), the machine routes (`hooks.ts`), the entrypoints `Ops`, `Mail` and `TodofyUiApi` (the page's API, for [programs](../../tools/programs/README.md)), cron, and every call of the core within its limit (`coordinator.ts`) |
| `worker/src/core/` | Host-testable pure TypeScript rules, vocabulary, validation and SQL definitions |
| `worker/src/runtime/coordinator.ts` | The only ledger writer; alarms, budgets, summary work and periodic ticks |
| `worker/src/runtime/ledger.ts` | Frozen events, compare-and-set transitions and owner request receipts |
| `worker/src/runtime/ending.ts` | A paid summary on its way into the ledger: kept in the object's storage until D1 has it |
| `worker/src/runtime/model.ts`, `model-settings.ts` | Provider-neutral Router calls and separate saved mail/report selections |
| `worker/ai/*.prompt` | The three AI features: a mail's summary, the daily summary, the daily picks |
| `worker/src/runtime/reports.ts`, `retention.ts` | Bounded reports/precompute and retention |
| `worker/src/runtime/notes-archive.ts` | The daily report's copy to a private application |
| `worker/src/runtime/owner-ui.ts`, `mail.ts` | Current owner/private Mail methods |
| `worker/src/runtime/backup.ts`, `metrics.ts`, `ops.ts` | Daily D1 snapshots, counters and content-free operations |
| `worker/src/runtime/op-catalog.ts` | ops.catalog.v1 run ledger (object SQLite `op_runs`, not D1) and the alarm's step of a run |
| `worker/src/core/sql/` | Every D1 statement and its expected index |
| `migrations/`, `api/`, root `proto/`/`contracts/` | Storage history, machine contract, current messages and frozen fixtures |
| `worker/test`, `tests/unit`, `tests/fakes`, `tests/runtime` | Vitest core/SQL/contract tests, schema parity tests, loopback providers and real paired workerd scenarios |

`worker/src/runtime/api.ts` holds the ledger readers behind `owner-ui`. The gateway's current public
entrypoints are `Ops`, `Mail` and `TodofyUiApi`. Historical column names mentioning Todoist remain data identities, not an active
integration. Do not rename stored identities during build or doc cleanup.

## 3. Core Worker rules

- `default.fetch` returns 404; the core has no public routes. The gateway reaches
  `COORDINATOR.getByName("inbox-v1")` over RPC, with arguments it chose itself.
- Public config, personal inputs and provider connections keep their existing separate owners.
- Expected outcomes return plain result objects matching the gateway RPC contract (`gateway-contract.md`).
- D1 uses `prepare(...).bind(...)`, `first/all/run` and atomic `batch`. DO SQLite uses synchronous
  `ctx.storage.sql.exec`. Alarms use epoch milliseconds; D1/business deadlines use Unix seconds.
- A body from outside is read with `readCapped` (`@ziyixi/proto/read-capped`), which cancels an oversized one without
  buffering the rest.
- Model transport uses `@ziyixi/model-router-client`. A deadline bounds headers and body; cancellation aborts the
  binding request. Prompts, input fencing, business retry and token reservation remain Todofy's responsibility.
- Use Vitest tests (`worker/test/`) for pure rules, SQL plans and contracts, real workerd tests (`tests/runtime/`) for
  stream/D1/DO behavior, and synthetic providers only.

## 4. Ledger, SQL and model invariants

Vocabulary comes from `worker/src/core/vocab.ts`, matching stored CHECK constraints and the generated messages' wire names.
User-facing Chinese labels live in the UI's label module. Source/event identities and payload hashes are frozen.

Every D1 statement is a `Query` constant under `worker/src/core/sql/`, with the key/index it uses. `worker/test/schema-sql.test.ts` discovers these
queries and checks their actual query plans. Keep active/due/attention predicates in the existing shared SQL rules,
not slightly different copies in readers. A page of events names its index (`INDEXED BY`): with a bound on both sides of
the time SQLite would leave the state's index for the one by time.

The 事件 page (`/events`) counts the browser's days with `SummarizeMailEvents`, the hours of a day or two with the same
method (`hours_start_time`, `hours_end_time`), and lists the chosen time with `ListMailEvents`. 每天的邮件 on 日报 draws
the same days; its delay and tokens come from `ListMetricDays`, which counts finished UTC days. What needs the owner is
one of its choices (`?state=attention`); a state is offered only while the chosen time has such mail, so the task states
of older rows do not show.

A state transition is one `(state,version)` compare-and-set plus its transition/summary/owner-action effects in the
same batch. Dependent statements are guarded by the preceding `changes() = 1`; a lost transition writes no
secondary record. Completion drops raw payload and freezes the summary/model. Deleted summaries leave the event
ledger, so they cannot be summarized again.

Only one coordinator may write a ledger. Recovery treats interrupted summaries as abandoned; a second live writer
would reset the first one's in-flight work. Keep this invariant on database restore, replacement and reverts.

A model call reserves tokens before execution, then settles actual or conservative unknown usage on every exit.
Saved model changes affect future work, not completed summaries. `GEMINI_DAILY_TOKEN_BUDGET` and historical metric
keys are legacy physical names covering the current provider-neutral calls. Do not reset budgets when changing
transport or model choice. The runtime scenarios compare both summary prompts with `tests/unit/golden/prompt_summary_*.txt`,
so change those together; the examples in the picks prompt are read by its own parser in a test. A changed prompt or
model also sits its exam by hand ([tools/evals](../../tools/evals/README.md)), because the model in use is a setting no
check sees.

Reports use their bounded recent-mail window and optional pending-mail carryover. The recommendation first reads again
the mails behind the items its last stored list has ahead (`aheadMails`), because a confirmed appointment asks for
nothing and leaves the pending list within days; a mail the owner dismissed or made a task of stays out. Precompute and on-demand work keep
the existing daily/hourly caps and bounded retry. An unusable result is not served as an empty successful report.
`REPORT_PRECOMPUTE_UTC` stays before 06:00 America/Los_Angeles in both halves of the year, because the Newsletter's
run at that hour prints the stored report; a later time would make it print the day before's.
Only the owner deletes summaries; ordinary retention does not. It only dismisses pending mail whose brief needs
no action after 72 hours ([mail-api.md](mail-api.md#mail-that-needs-no-action)). Source constants and SQL own
current bounds.

## 5. Gateway and current APIs

The kit's `ownerService` checks Access before anything of the owner host is answered, and exact Origin, CSRF header and
JSON before a mutation's body is read. Machine routes retain their existing credential/error envelopes; owner APIs use
`google.rpc.Status`.

Successful core answers remain pre-encoded through the gateway except list pages, whose opaque tokens it composes.
Do not decode and rewrite large summaries, reports or legacy text just to forward them. Binding-provided Mail access gates reads/writes before body parsing.

The authoritative RPC shapes and errors are in [gateway-contract.md](gateway-contract.md); public owner/report/mail
messages are in root proto. Update both sides of an internal signature in one change, with compatible deployment
ordering. The dated old-client responses were removed on 2026-12-11 ([history](../../docs/history.md#owner-api-compatibility)).

## 6. Backups, metrics and local harness details

Daily backups freeze their column set, write table parts and the manifest last, and temporarily hold ledger writes.
The coordinator runs the shared D1 host before ledger work, including interrupted summaries, metrics and retention.
Keep the root `todofy-d1-backup-v1` layout. Keep table removals and stored-value rewrites aligned in the migrations,
`worker/src/core/sql/restore.ts` and `tools/backup_restore.py`. See [setup/recovery](cloudflare-setup.md#7-backups-and-restore). The newest complete backup also goes to Dropbox:
the core calls Storage's `BackupObjects` over JS RPC (`BACKUP_COPIES`), never while a backup job holds the ledger and
only in alarm invocations without a summary or run step. Job, copy and retention are the shared host's
(`@ziyixi/backup-kit`); `worker/src/runtime/backup.ts` names the tables: a migration that adds one, or a column, adds it
there.

Analytics Engine is write-only from Workers and best-effort. Points contain route templates, safe codes, timings and
counts, never subject/body/owner/URL. D1 `daily_metrics` supplies finished-day UI trends. Physical `gemini_*` keys and
pre-retirement `todoist_*` rows keep their historical meaning; missing observations stay unrecorded.

The metrics walker uses indexed transition pages and bounded flushes. It checks the saved cursor's row identity so
switching/restoring D1 cannot silently skip reused row IDs. Lost or changed state restarts observations rather than
inventing a successful empty period. Metrics failures never change the business outcome they describe.

The real local harness deliberately handles these observed platform behaviors:

- `wrangler dev` can hold a headers-only refusal until the unread body is cancelled.
- Its pooled proxy can lose an unsafe method at the idle timeout. The existing harness refreshes an idle connection
  with a safe GET; it does not retry the business request itself.
- Local D1/R2 use SQLite. Do not open a second CLI writer beside a running server. `Worker.d1` uses that server's
  Local Explorer; bucket file reads happen after the server stops.
- Each test process/pair owns its ports, registry and persist state. A standalone gateway cannot accidentally reach
  another test's core. Cancellation/deadline tests use actual hangs and socket cleanup, not sleeping assertions.
- Bazel supplies the pinned Node and native workerd;
  it does not perform an unpinned runtime download or run package generation during a test.

Operational views show counts/status, not private content. Use owner health for backup state, Home for shared usage
and Workers logs for safe error types/codes. A production content read or a real model/recompute requires its own
current authorization; local fixtures do not prove business success.

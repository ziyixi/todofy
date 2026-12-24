# `ops-v1`: personal-cloud operations contracts

A small, typed RPC surface on each app so that one dashboard Worker (`home`, in
[`dashboard/`](../../dashboard/)) can show health, run a daily end-to-end canary and apply quota guardrails. It is a
contract between each app and that dashboard, and names no app: any app answers it under its own name. Applications do not import one another's implementation code.

The source of truth is the IDL [`proto/ops/v1/ops.proto`](../../proto/ops/v1/ops.proto): its services
are the methods, its messages and enums the values, and its `common.wire.v1` options every value rule
(formats, allowed codes, sizes, bounds, which fields a state requires or forbids; [proto/README.md "Value
rules"](../../proto/README.md#value-rules)). Every producer and the dashboard read and write ops-v1 with
the code generated from it and the wire JSON codec (`proto/ts/wire-json.ts`,
`ziyixi_proto.wire_json`), which checks those rules on every read and every write, so a value that
breaks the contract never leaves an app. Frozen producer and consumer golden tests protect the published wire bytes.

| File | Purpose |
| --- | --- |
| [`proto/ops/v1/ops.proto`](../../proto/ops/v1/ops.proto) | The contract: services, messages, enums and value rules |
| `ops-v1.schema.json` | JSON Schema 2020-12 **generated** from the IDL (`proto/tools/gen_schema.py`), one `$defs` entry per input and output (table below), per format and per enum; never edited by hand, `//proto/tools:schema_test` fails when stale. Kept for readers outside the monorepo and as the oracle the tests check the codec against. The names the hand-written schema had (`App`, `Counters`, `Metrics`, `Modes`, `OpsErrorCode`) still resolve, as aliases of what the IDL generates (`ALIASES` in `gen_schema.py`) |
| `ops-v1.ts` | `OPS_LIMITS`: the rules no codec can check (relative to a clock or to a whole message); the TS Workers import it by relative path, `todofy-core` keeps the same numbers |
| `legacy/ops-v1.schema.json` | The hand-written schema the dashboards deployed before the move validate answers with, frozen: Mail Hero's golden test proves its answers still pass it, and `todofy/tests/unit/test_ops_contract.py` that the generated schema gives the same verdicts |
| `validate.mjs` | Dependency-free validator for the JSON Schema keywords the contracts use; Mail Hero's golden test checks answers against the legacy schema with it, and Watch's, mailsort's, recall's and the links app's tests against the generated one |
| `fixtures/<Def>/*.json` | Valid examples of each input/output; `fixtures/invalid/<Def>/*.json` must fail |
| `deployment-modes.json` | The modes each app with an `OpsStatus` fixture writes even on a `status_unavailable` status (its deployment variables, the hard bounds, "modes" below; a stricter runtime state an operation sets is a signal, never one of them); `proto/test/ops.test.ts` checks every `OpsStatus` fixture against it, and each app's own tests check only its own |
| `IMPLEMENTATION.md` | Current adapter read budgets, counters, guard and canary behavior |

Checks belong to `//proto:check` and the producer/Home application `:check` roots:

- `proto/test/ops.test.ts` and `proto/test/python/test_ops.py`: every valid fixture round-trips byte for
  byte through both codecs (strict and lenient reads), every invalid one is refused by a strict read,
  and a lenient read tolerates exactly what the consumer rules allow (an unknown field, a new code of
  an open list); `proto/test/cross-language.test.ts` compares the two languages on the same bytes.
- `todofy/tests/unit/test_ops_contract.py`: the generated schema gives every fixture the verdict of the
  reference validator (Python `jsonschema`) and the codec agrees with it; thousands of mutations of the
  valid fixtures get the same verdict from the generated and the legacy schema; the generated schema
  stays inside the keyword subset `validate.mjs` implements.
- Golden tests (`mail-hero/worker/test/ops-golden.test.mjs`,
  `todofy/worker/test/ops-golden.test.ts`, `dashboard/worker/test/ops-golden.test.ts`): the exact bytes
  each app answers (or the dashboard sends and keeps) for fixed synthetic state; Mail Hero's are also valid under
  the legacy schema. Watch, mailsort and recall (`worker/test/ops-golden.test.ts` in each) are held to the
  generated schema and their frozen fixtures.
  The links app follows the same pattern: `links/worker/test/ops-status.test.ts` fixes its answers to
  `OpsStatus/links-ok.json` and `OpsStatus/links-degraded.json`.
- `dashboard/worker/test/ops-client.test.ts` checks the caller: only the methods of the generated
  services, every declared error code.

## Transport

Each app's TypeScript Worker exports a named `WorkerEntrypoint` class `Ops` (from `cloudflare:workers`)
next to its unchanged default handlers:

| App | Worker (script) | Exported from | Implementation |
| --- | --- | --- | --- |
| Mail Hero | `mail-hero` | `mail-hero/worker/src/index.ts` | in the Worker; state in the `MailCoordinator` object |
| Todofy | `todofy` (the gateway) | `todofy/gateway/worker/src/index.ts` | forwards to `TodofyCore` RPC methods in `todofy-core` |
| the watch app | `watch` | `watch/worker/src/index.ts` | in the Worker; state in the `WatchState` object (its own SQLite only) |
| mailsort | `mailsort` | `mailsort/worker/src/index.ts` | in the Worker; state in the `MailsortState` object (its own SQLite only) |
| the links app | `links` | `links/worker/src/index.ts` | in the Worker: one D1 read, and the backup facts of the `LinksBackup` object |
| Fleet | `fleet` | `fleet/worker/src/index.ts` (`Ops`) | read-only receipt projection in `FleetState` SQLite |
| Newsletter | `fleet` | `fleet/worker/src/index.ts` (`VpsOps`, props `app = "newsletter"`) | independently observed VPS process/release metadata; no command surface: Newsletter has no operation |
| Codex gateway | `fleet` | `fleet/worker/src/index.ts` (`VpsOps`, props `app = "codex-gateway"`) | independent VPS observation |
| Recall | `recall` | `recall/worker/src/index.ts` | RecallState SQLite |
| Tasks | `tasks` | `tasks/worker/src/index.ts` | bounded D1 reads and TaskJobs backup facts |
| Personal MCP | `personal-mcp` | `personal-mcp/worker/src/index.ts` | SubscriptionStore status and restore/backup facts |
| Storage | `storage` | `storage/worker/src/index.ts` | StorageState SQLite: quota, provider, scan, backup and restore facts; its op runs |
| Traces | `traces` | `traces/worker/src/index.ts` | TracesState SQLite: when an export last arrived, the days not archived yet, backup and restore facts |
| Newsletter console | `newsletter-console` | `newsletter-console/worker/src/index.ts` | in the Worker: its own Access settings, Newsletter origin and static assets; reads nothing from Newsletter |
| Component library | `ui` | `ui/worker/src/index.ts` | in the Worker: its own Access settings; it has no API and no data |
| Money | `money` | `money/worker/src/index.ts` | in the Worker: its Access settings, and the `MoneyState` object's last hand-over time and backup facts |
| Books | `books` | `books/worker/src/index.ts` | in the Worker: its Access settings, and the `BooksState` object's queue and backup facts |
| Piano | `piano` | `piano/worker/src/index.ts` | in the Worker: its Access settings, and the `PianoState` object's count of pieces and backup facts |
| Programs | `api` | `api/worker/src/index.ts` | in the Worker: its Access settings, and the `ApiState` object's count of programs and calls and backup facts |
| Memory | `memory` | `memory/worker/src/index.ts` | in the Worker: its Access settings, and the `MemoryState` object's last day an assistant read it and backup facts |
| Model Router | `model-router` | `model-router/worker/src/index.ts` | request aggregates and RouterEngine backup facts |
| Website relay | `ziyixi-notion-publish` | `website-relay/worker/src/index.ts` | website synchronization observation |

The dashboard binds them with service bindings:

```toml
[[services]]
binding = "MAIL_HERO"
service = "mail-hero"
entrypoint = "Ops"

[[services]]
binding = "TODOFY"
service = "todofy"
entrypoint = "Ops"

[[services]]
binding = "WATCH"
service = "watch"
entrypoint = "Ops"

[[services]]
binding = "LINKS"
service = "links"
entrypoint = "Ops"
```

The method signatures are the generated services' wire types (`@ziyixi/proto/ops/v1/ops_wire`, types
only): `OpsService` on every app, `CanaryProducerService` on Mail Hero and `CanaryConsumerService` on Todofy.
Home keeps the digest itself and sends it nowhere (`dashboard/docs/design.md` §5.5); there is no `reportOps` service. An app's `Ops` class `implements` its services;
the dashboard types its bindings with them:

```ts
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
interface MailHeroOpsEntrypoint extends Rpc.WorkerEntrypointBranded, ops.OpsService, ops.CanaryProducerService {}
interface TodofyOpsEntrypoint extends Rpc.WorkerEntrypointBranded, ops.OpsService, ops.CanaryConsumerService {}
interface Env { MAIL_HERO: Service<MailHeroOpsEntrypoint>; TODOFY: Service<TodofyOpsEntrypoint> }
```

`status()`, `canaryDelivery(eventId)` and `canaryResult(eventId)` take their request's fields as
positional arguments (`common.wire.v1.method.positional`), so the RPC calls are exactly the ones before
the IDL; `toWireArguments`/`fromWireArguments` convert them.

There is no new public HTTP route and no Access policy for this surface: a service binding can only be
created by a Worker deployed in the same Cloudflare account, which is the trust boundary (whoever can
deploy there can already read the D1 databases). The default `fetch`, `email` and `scheduled` handlers
keep their exact behaviour. RPC arguments and results are structured-clone values; this contract uses
only JSON values.

Website synchronization (`notion-publish`) answers `status()` with its signals only. Its evidence and owner requests
are the relay's own contract, `proto/website/sync/v1/sync.proto`, on a second entrypoint `WebsiteSync` (Home's
`WEBSITE_SYNC` binding): complete content checks, active Actions runs and
verified publications have separate timestamps. Home reads `getSyncStatus()` with each `status()` poll, sends owner
actions by UUID and persists their receipts before dispatch. `accepted` identifies an Actions run; it does not
assert deployment success. Website request receipts do not expire. A repeated uncertain UUID looks up that exact
run and never dispatches again.

The website signals are `website_sync_stale`, `website_sync_failed`, `website_sync_blocked`,
`website_sync_unconfirmed`, `website_sync_provider_unavailable` and `website_sync_unobserved`. The last two
name their cause in a metric `reason_<cause>`, the status's `error_code`:

- `website_sync_provider_unavailable`: the GitHub token is missing (`not_configured`), or GitHub refuses it or what it
  may do (`github_permission_denied`). It stays until someone repairs the token, so Home's policy holds it as security.
- `website_sync_unobserved`: a cause that passes by itself or lies with the website. GitHub did not answer
  (`github_unavailable`), asked to wait (`github_rate_limited`) or answered something else (`github_response_invalid`);
  or the website did not say what it serves (`website_observation_failed`), or serves another build than the last
  verified release while no release is on its way (`website_identity_mismatch`).

While GitHub cannot be read the relay is `down`: observation is unknown (Home shows it so, never as an app that is
down) and the last check and publication evidence stay intact. With the website's two causes GitHub's evidence was
read, so the other signals come too. Public website HTTP availability is monitored separately. Failed-run reminders use the stable attempt start time, so
refreshes do not reopen a dismissed incident and a different failed run can alert again.

## Methods

| Method | App | Input (`$defs`) | Output (`$defs`) | Writes |
| --- | --- | --- | --- | --- |
| `status()` | every app | – | `OpsStatus` | none (an app may re-arm its own missing scheduler alarm, below) |
| `setGuard(input)` | guard-capable apps | `SetGuardInput` | `GuardState` | the app's Durable Object storage |
| `startCanary(input)` | Mail Hero | `StartCanaryInput` | `StartCanaryResult` | one synthetic message and delivery (D1, R2) when queued |
| `canaryDelivery(eventId)` | Mail Hero | `EventId` | `CanaryDelivery` | none |
| `canaryResult(eventId)` | Todofy | `EventId` | `CanaryResult` | none |

**Errors.** A method rejects only with `new Error(code)` where `code` is an `ErrorCode` (`ops.v1.ErrorCode`; the
schema's `OpsErrorCode` is the same list under its earlier name)
(the message crosses RPC intact): `invalid_input` (the input fails the contract's rules or a rule below; do not
retry unchanged), `busy` (try again in a minute), `unavailable` (storage or an internal call failed; try
again later). Every expected outcome is a value (`paused`, `unavailable`, `not_seen`, ...). A caller
treats any other rejection (binding error, deploy in progress, an unknown method on an older release)
like `unavailable`.

**Content rule.** Outputs carry only codes, numbers, booleans, timestamps, event IDs, run IDs and the
apps' own UI URLs: never subjects, addresses, bodies, headers, attachment names, URLs of webhook
targets, tokens or remote response text. The outputs are closed (only the IDL's fields, numeric-only
metrics and counters, the `Code` format for every name and code), and the codec checks that on every
answer an app writes, so a leak fails before it leaves the app and a test catches it; each app's implementation tests seed mail and assert that none of its text appears.

### `status()`

A snapshot built only from bounded, indexed reads (per-app budget in `IMPLEMENTATION.md`); it writes no
data and never aggregates an unbounded table. The one write allowed: an app that schedules itself may re-arm
its own scheduler alarm when none is set (the watch app's `WatchState` does, so the dashboard's tick revives a
lost alarm; `IMPLEMENTATION.md` §3c). Poll it no more often than every 10 minutes
(`OPS_LIMITS.statusMinIntervalSeconds`).

- `health`: `down` when maintenance mode is on or the snapshot could not be read (signal
  `status_unavailable`, `counters` then empty); otherwise `degraded` when any signal is `warning` or
  `critical`; otherwise `ok` (`info` signals allowed). Model Router reports the critical `maintenance_mode`
  signal and keeps its other observations during maintenance.
- `modes`: booleans; `maintenance` always present. Mail Hero: `force_send_paused` (deployment variable),
  `send_paused` (owner switch), `forwarding` (mode forward with a current endpoint), `backup_active`.
  Todofy: `processing_paused`, `backup_active`. The watch app: `maintenance` during recovery
  and `notifications` (its TASKS binding is configured: the daily digest and urgent changes go to Tasks). mailsort:
  `maintenance` during recovery, `mode_limited` (the deployment variable MODE is below live), `live`, `sorting_off`,
  `breaker` (legacy field, currently false; a `status_unavailable` status has only `maintenance` and `mode_limited`). recall:
  `maintenance` (always false: it has no maintenance switch). Personal MCP, Storage, Money, Books, Piano, Programs and
  Traces: `maintenance` (true while a restore of its store is unfinished; it then refuses every request, but Traces still
  takes exports and answers Home). Links reports `maintenance` during database recovery.
  The Newsletter console and the component library report `maintenance` as false. Newsletter: `maintenance` (always false)
  and `deployment_paused` (its drain state is draining or frozen). A `status_unavailable` status has only the deployment
  variables (`deployment-modes.json`); the keys read from storage (Mail Hero `send_paused`, `forwarding`,
  `backup_active`; Todofy `backup_active`) are then simply absent from the map: `modes` is a
  `map<string, bool>` whose only required key is `maintenance` (`required_keys` in the IDL). A deployment variable
  stays the hard bound: an app acts on the stricter of it and the runtime state an operation of its catalog sets
  (IMPLEMENTATION.md §1), and that state is reported as the signal `op_paused`, never as a mode.
- `guard`: the effective `GuardState` (below).
- `signals`: active conditions only, at most 16, sorted by severity (critical first) then code. `metrics`
  are numbers only; `since` when the app tracks the start of the episode.
- `counters`: numbers only, at most 32 keys; a counter the app could not read is left out.
- `last_backup_at`: the app's last complete backup, or null.
- `jobs`: the app's scheduled jobs as their record tells them (`common.jobs.v1.Job`, [docs/jobs.md](../../docs/jobs.md)), at
  most 16, each with at most 8 runs. Home only shows them; what needs attention is a signal.
- `ui_url`: `https://<owner UI host>/`, or null when the Worker does not know its host.
- `capabilities`: what this release supports. Mail Hero `canary_producer`, `guard`, `op_catalog`; Todofy
  `canary_consumer`, `guard`, `op_catalog`; Watch and Personal MCP `guard`, `op_catalog`; mailsort, recall, Tasks,
  Storage, Model Router and the links app `op_catalog`. `op_catalog`: the same `Ops` entrypoint also answers
  `ops.catalog.v1` (operation runs, below). The dashboard checks them before using a feature. The other
  apps expose no capabilities. Only an app with `guard` accepts a shed; every other one refuses `setGuard` with
  `invalid_input` (mailsort still accepts `normal`).
- `credentials`: the credentials the app holds that its app.toml marks for the owner's offline copy, each name once
  with its `fingerprint` (16 lowercase hex digits: the first 64 bits of SHA-256 over
  `todofy-credential-fingerprint-v1`, the app, the name and the value, one per line), never a value; one the app does
  not hold now is left out, and an app with none leaves the field out. Only an app.toml's vaulted credentials, all
  random keys, tokens or their digests, are fingerprinted (each app's `VAULT_CREDENTIALS`, generated by
  `tools/service-catalog/catalog.py`; `@ziyixi/ops-kit` computes them). The dashboard compares them with the copy's own
  fingerprints. `credential-fingerprints.json` holds synthetic cases that both this function's TypeScript and the
  copy's tool check.

Signal codes (severity):

| App | Codes |
| --- | --- |
| every app | `maintenance_mode` (critical), `guard_shed` (info, `seconds_left`), `status_unavailable` (critical); in an app with a timed pause operation, `op_paused` (info, `seconds_left`, `since` its beginning: the pause holds); in an app that takes pushed settings, `setting_refused` (warning, `count`, `since` the oldest refused version's publishing: the newest version of a setting is not the one in use, because the app refused it; its `listSettings`, common.settings.v1, says which and why) |
| Mail Hero | the alert signals of `alerts.ts` with their metrics: `capacity_70` (warning), `capacity_85`, `capacity_95`, `backup_stale`, `endpoint_blocked` (critical), `pending_stale`, `parse_failed`, `endpoint_paused`, `delivery_failed`, `policy_error` (warning); plus `force_send_paused`, `send_paused`, `ingest_quota_80`, `ingest_rejecting` (`count`: today's refused reservations), `inbound_silent` (`age_seconds`: no real mail saved for 36 hours while forwarding) (warning; critical with `missed` as soon as Gmail received at least 3 mails since the last saved one, the first over 30 minutes ago, by Mailsort's count), `forwarding_off`, `backup_active` (info); with its `BACKUP_COPIES` binding `second_copy_failed`, `second_copy_stale` (36 hours) and `second_copy_missing` as in the shared row below, and `second_copy_retention_held` (warning, `lineage_changed` or `lineage_unchecked`, `hold_days_left`: the rolling retention holds another lineage's snapshots, at most 60 days) |
| watch | `backup_stale` (critical, `age_seconds`, `has_backup`: no complete backup, daily or manual, for 3 days; without one, 3 days after its first step), `backup_failed` (warning: the last backup job, daily or manual, failed, and none has succeeded since), `watches_broken` (warning, `count`: watches failing their third check in a row or more), `scheduler_stale` (warning, `hours`: no scheduler pass for over 12 h while a watch is to be checked; no metric when none ever ran), `notify_unsettled` (warning, `open`, `failed`: a notification whose task Tasks has not created 24 h after it was frozen, or one given up or refused in the last 7 days) |
| mailsort | `backup_stale` (critical, `age_seconds`, `has_backup`: no complete backup, daily or manual, for 3 days; without one, 3 days after its first job), `maintenance_mode` (critical: a restore is unfinished), `gmail_auth_failed` (critical, `failures`: Google refused the grant three times and the Worker stopped calling it), `backup_failed` (warning: the last backup job, daily or manual, failed, and none has succeeded since), `gmail_not_configured` (warning: the owner has not put the Gmail grant), `sync_stale` (warning, `minutes`: no complete sync for 30 min while the mode reads Gmail and the grant works), the selected classification provider's last failure (`google` is Gemini) `claude_not_configured`, `claude_auth`, `claude_unavailable`, `claude_spend_limit`, `codex_not_configured`, `codex_auth`, `codex_unavailable`, `codex_quota`, `openai_not_configured`, `openai_auth`, `openai_unavailable`, `google_not_configured`, `google_auth`, `google_unavailable` (warning; after a failed request `rpc_code`, `http_status` when the Router refused by one, 1 for its reason such as `model_unavailable`, `age_hours` since the first failure in a row), `prompt_changed` (info, `age_seconds`: the owner saved the classification prompt in the last 7 days); legacy Clef-era codes remain valid open-list values |
| recall | `device_stale` (warning, `count`, `hours`: a desktop device seen in the last 30 days without an upload for 24 h), `archive_not_connected` (warning: the Dropbox backup is not connected, or Dropbox refused its token), `archive_behind` (warning, `hours`, `since`: a change has waited more than 24 h for Dropbox, counted from the connection at the earliest), `no_captures` (warning, `visits`: yesterday had visits of ten seconds or more on pages that keep their text and no capture of them arrived), `items_rejected` (warning, `count`: uploads lost items in the last 24 h), `storage_high` (warning past 850 MiB, critical at the 900 MiB budget; `used_mib`, `budget_mib`), `upload_over_budget` (warning: today's row budget ran out), `reads_over_budget` (warning, `rows_read`, `budget`: today's rows read stopped the change feed, or the searches too), `restore_drill_failed` (warning: the last monthly read-back of the Dropbox archive found it is not what recall wrote or holds, until one passes), `restore_drill_stale` (warning: no passed read-back for 35 days, counted from the archive's first complete pass), `no_device` (info: before the first upload) |
| Tasks | `backup_stale` (critical, `age_seconds`, `has_backup`: no complete backup, daily or manual, for 3 days; without one, 3 days after its first step), `gtd_stale` (warning, `age_hours`: no day counted for 48 h; without one, 48 h after the jobs object first ran), `backup_failed` (warning: the last backup job failed), `backup_verify_failed` (warning, metrics: each problem's count by its code, such as `part_missing`, `sha256_mismatch`, `rows_mismatch` or `storage_error`: the last backup verification failed, until a later one passes), `mac_app_behind` (warning, `behind_hours`, `mac_app_build`, `mac_feed_build`: the Mac app's reported build has been below the update feed's newest for 6 hours of reports, until a report shows it updated or caught up; nothing once no report came for 7 days) (`review_overdue` was retired with the weekly review task on 2026-12-07) |
| links | `backup_stale` (critical, `age_seconds`, `has_backup`: no complete backup, daily or manual, for 3 days; without one, 3 days after its first step), `backup_failed` (warning: the last backup job, daily or manual, failed, and none has succeeded since) |
| Todofy | `attention`, `due_backlog`, `processing_paused`, `gemini_budget_80`, `backup_failed` (warning); `gemini_budget_95`, `backup_stale` (critical); `backup_disabled`, `backup_active` (info) |
| Fleet | `host_never_seen`, `host_stale`, `host_missing`, `daemon_k3s_inactive`, `daemon_k3s_failed`, `daemon_k3s_missing`, `daemon_k3s_unknown`, `daemon_k3s_activating`, `daemon_k3s_deactivating`, `daemon_cloudflared_inactive`, `daemon_cloudflared_failed`, `daemon_cloudflared_missing`, `daemon_cloudflared_unknown`, `daemon_cloudflared_activating`, `daemon_cloudflared_deactivating`, `daemon_ssh_inactive`, `daemon_ssh_failed`, `daemon_ssh_missing`, `daemon_ssh_unknown`, `daemon_ssh_activating`, `daemon_ssh_deactivating`, `cluster_degraded`, `cluster_unavailable`, `cluster_unknown`, `disk_high`, `memory_high`, `deployment_pending`, `host_component_outdated`, `workload_unready`, `workload_job_failed`, `workload_image_pull_failed`, `workload_inventory_incomplete` (daemon failures and a missing heartbeat critical; a daemon `unknown` (state unreadable) a warning for its first ten minutes, then critical; an incomplete workload inventory info; a labelled Deployment not ready warns only after ten minutes, a labelled CronJob whose last run failed warns at once, a labelled workload whose Pod waits on its image warns after ten minutes, each with a count metric; `host_component_outdated` (the host's k3s is older than the observer image's pin) ([fleet-report-v1](../fleet-report-v1/README.md)) and other readiness/capacity conditions warning) |
| Newsletter | `host_never_seen`, `host_stale`, `host_missing`, `newsletter_unavailable` (critical), `newsletter_side_effect_unknown` (warning, `count` and `delivery`: unknown delivery and packet records, every unknown one when the observer does not classify; `unknown_revision` when reported), `newsletter_delivery_rejected`, `newsletter_delivery_overdue` (warning: no delivery evidence, none accepted on the due Los Angeles day by 09:30 there, or an unknown one older than 2.5 h; `daily_job_failed` 1 when the job that starts the day failed; when the due day's run is reported, `run_<reason>` 1, or its state where it gave no reason, and `step_<error>` with how many steps failed with an error, the most common one named; `run_missing` 1 when the schedule started none), `deployment_pending` (warning), `newsletter_unknown` (info, `unknown_count`, `unknown_revision`), `newsletter_paused`, `newsletter_delivery_accepted` (info); the last configuration check: `newsletter_config_failed` (warning: it ended with an error), `newsletter_config_stale` (warning: none for 30 minutes), `newsletter_config_pending` (info: the active configuration is not yet the wanted or pinned one), `newsletter_config_current`, `newsletter_config_pinned`, `newsletter_config_unobserved` (info: it is the wanted one, it is the pinned one, or nothing usable was reported); and the shared workload codes below |
| Newsletter console | `access_not_configured` (critical, as for ui), `ui_unavailable` (critical: `PUBLIC_HOST` is not a plain host name, or the static assets do not serve the page), `upstream_not_configured` (critical: `NEWSLETTER_ORIGIN` is not an exact https origin). The console's own availability only; Newsletter's records are the row above |
| ui | `access_not_configured` (critical: the Access issuer, audience, owner or an alias is missing or malformed, or the local-only dev bypass is switched on: every owner page is refused; each wrong setting is a metric of 1, the Worker variable in lower case: `access_issuer`, `access_audience`, `access_owner`, `access_owner_aliases`, `dev_auth_bypass`) |
| Money | `access_not_configured` (critical, as for ui), `ledger_stale` (warning: the last accepted hand-over of current days is over 50 hours old, two missed daily runs; silent before the first one), `maintenance_mode` (critical: a restore is unfinished), `backup_stale` and `backup_failed` as for Personal MCP. No amount and no count |
| Books | `access_not_configured` (critical, as for ui), `conversion_stuck` (warning, `waiting_books`: a book has waited two hours for the converter), `maintenance_mode` (critical: a restore is unfinished), `backup_stale` and `backup_failed` as for Personal MCP. No title and no word of a book |
| Piano | `access_not_configured` (critical, as for ui), `maintenance_mode` (critical: a restore is unfinished), `backup_stale` and `backup_failed` as for Personal MCP. No title, composer or practice time |
| Programs | `access_not_configured` (critical, as for ui: the owner's page; no program needs it), `maintenance_mode` (critical: a restore is unfinished), `backup_stale` and `backup_failed` as for Personal MCP. No program's title and no method |
| Memory | `access_not_configured` (critical, as for ui: the owner's page; the assistant does not need it), `memory_unread` (warning: an assistant or a scheduled run read it before and none has for 3 days, so what connects them is broken; silent before the first read), `maintenance_mode` (critical: a restore is unfinished), `backup_stale` and `backup_failed` as for Personal MCP. No memory, no topic and no count |
| Flows | `access_not_configured` (critical, as for ui: the owner's page), `maintenance_mode` (critical: a restore is unfinished), `run_failed` (warning, `count`: runs that ended in failure in the last 7 days), `start_stuck` (warning, `count`: flows whose source gave no answer for more than two hours, or never gave one), `backup_stale` and `backup_failed` as for Personal MCP. No link, title or text |
| Codex gateway | `host_never_seen`, `host_stale`, `host_missing`, `codex_gateway_unavailable` (critical), `codex_login_invalid` (warning: the gateway's own health reports three model-auth failures in a row with no success since), `deployment_pending` (warning), and the shared workload codes below. Process, deployment and the gateway's last login outcome; quota is checked by callers. |
| Newsletter, Codex gateway | their own labelled Deployments and CronJobs, less the main process the row above judges, by the rules of the Fleet row: `workload_unready` (warning, `count`: not ready for ten minutes), `workload_job_failed` (warning, `count` and for each named job `job_<job>_<why>` with its exit code, or `job_<job>` 1 while the observer could not read why, and `reason_<code>`, how many of them recorded that code for their run: a CronJob's last run failed; Newsletter's daily job also carries `run_<reason>` and `step_<error>` of the run that stopped), `workload_image_pull_failed` (warning, `count`: a Pod has waited on its image for ten minutes) |
| Personal MCP | `backup_stale` (critical, `age_seconds`, `has_backup`: no complete backup, daily or manual, for 3 days; without one, 3 days after its first job), `maintenance_mode` (critical: a restore is unfinished), `backup_failed` (warning: the last backup job, daily or manual, failed), `backup_verify_failed` (warning, metrics: each problem's count by its code, such as `part_missing`, `sha256_mismatch`, `rows_mismatch` or `storage_error`: the last backup verification failed, until a later one passes), `delivery_failed` (warning, `count`: callbacks that failed for good), `source_unavailable` (warning, `count`: subscribed sources whose last check failed, or not yet checked since a restore), `subscription_rejected` (warning, `rpc_code`: the last subscription request was refused) |
| Traces | `ingest_not_configured` (critical: the deployment names no exporters' token, so every export is refused), `ingest_silent` (warning, `hours`: exports came before and none for 3 hours), `archive_late` (warning, `days`: the oldest closed day still waits for the archive two days on), `maintenance_mode` (critical: a restore is unfinished), `backup_stale` and `backup_failed` as for Personal MCP |
| Tasks, Personal MCP, links, mailsort, watch, Money, Books, Piano, Programs, Memory, Traces, Todofy, Flows | with their `BACKUP_COPIES` binding (the second copy of the newest backup, [docs/backup-second-copies.md](../../docs/backup-second-copies.md)): `second_copy_failed` (warning, metrics: the code the last copy job ended with, such as `storage_error`, `caller_not_allowed`, `quota_exceeded` or `copy_conflict`, until a copy completes, or, on a new account, what fetching the old copy back waits for: `storage_not_connected`, `storage_restoring`, `list_failed`), `second_copy_stale` (warning, `age_seconds`, `has_copy`: the backup the newest complete copy holds completed more than 3 days ago; without one, 3 days after the copy found its binding), and `second_copy_missing` (warning, `copy_missing`: the files of the last complete copy a copy job's check found gone or changed in size, until a later check finds none); none without the binding |
| mailsort, Personal MCP, watch | their own monthly restore drill of the newest backup: `restore_drill_failed` (warning, `age_hours` and the code it ended with as a metric: the newest drill failed, until one passes), `restore_drill_stale` (warning, `has_passed`, `age_hours`: no passed drill for 35 days, counted from the first drill while none has); none before the first drill |
| Storage | `maintenance_mode` (critical: a restore is unfinished), `backup_stale` (critical, `age_seconds`, `has_backup`: no complete daily backup for 3 days; without one, 3 days after its first job), `provider_connection_invalid`, `provider_insufficient_space` (critical, `age_seconds`: the newest Dropbox error while it still occurs, a full Dropbox until a write succeeds after it), `quota_exceeded` (critical, `used_bytes`, `limit_bytes`: every namespace's bytes reached the quota; tier-B writes are refused), `backup_failed` (warning: the last backup job failed), `second_copy_failed`, `second_copy_stale`, `second_copy_missing` (warning, the same conditions as the shared copy job above), `provider_not_connected` (warning), `provider_error` (warning, `age_seconds`: another Dropbox error while it still occurs), `quota_warning` (warning, `used_bytes`, `limit_bytes`: 80% of the quota), `scan_stale` (warning, `age_hours`, `has_scan`: connected, and no object scan set the namespace totals for a week), `machine_auth_refused` (warning, `refused`: at least 100 refused application keys in a UTC day), `restore_drill_failed` (warning, `apps`, then `app_<app>` and `reason_<reason>` while the 12 metrics last: the newest monthly drill of an app's second copy, or of Storage's own backup, found it wrong), `restore_drill_stale` (warning, the same metrics: apps without a passed drill for 35 days, or new ones without a first backup 3 days after their first drill), `copy_retention_failed` (warning, `namespaces`: second copies whose retention plan failed three times in a row), `vps_backup_stale` and `kv_backup_stale` (warning, `has_backup`: no committed VPS or KV store backup for 36 hours), `vps_copy_stale` and `kv_copy_stale` (warning, `has_copy`: a newer backup waits and the newest second copy is over 3 days old), `code_backup_stale` (warning, `has_backup`: no committed backup of the repositories for 36 hours), `code_drill_stale` (warning, `has_drill`: no passed drill of them for 8 days), `provider_unavailable` (info, `age_seconds`: a rate limit or outage while it still occurs) |
| Model Router | `maintenance_mode` (critical), `model_execution_unknown` (warning, `count`: requests still running more than 15 minutes after acceptance, a batch turn 7 hours and a private batch 25, in the bounded two-day window), `backup_stale` (critical, `age_seconds`, `has_backup`: no complete backup, daily or manual, for 3 days; without one, 3 days after its first step), `backup_failed` (warning: the last backup job, daily or manual, failed, and none has succeeded since), `restore_drill_failed` (warning: the newest weekly restore drill of the newest backup found a fault, until one passes), `restore_drill_stale` (warning, `has_passed`, `age_hours`: no passed drill for 7 days, counted from the first drill while none has), `budget_premise_broken` (warning, `calls_over_bound`, `batches_over_reservation`: a premise of contracts/model-budget-v1 broke, a settled call above its caller's `per_call_usd` this UTC month while the bound is still below it, or a private batch above its reservation in the last week), `provider_auth_failed` (critical, `<provider>_auth_failures`: an API provider refused the Router's key three times in a row in the last day with no success since), `anthropic_spend_80` (warning, `percent`: the month's Anthropic estimate reached 80% of its stop), `api_spend_limit` (warning, `<provider>_estimated_month_usd`: providers whose month estimate reached their stop), `caller_spend_limit` (warning, `count` and `caller_<caller>`, the percentage of its cap used: callers whose month estimate reached their monthly cap in model-router's budget.json), `machine_credential_short` (warning: a machine token is shorter than 32 characters) |

Counter names are listed per app in `IMPLEMENTATION.md`. New codes and counters may be added in ops-v1;
the dashboard shows unknown ones generically.

### `setGuard(input)` → `GuardState`

`{level: "shed", reason, until}` asks the app to defer deferrable background work until `until`;
`{level: "normal", reason, until: null}` ends it. `reason` is a code chosen by the caller (for example
`d1_reads_high`); `until` must be in the future and at most 36 hours ahead of the app's clock
(`OPS_LIMITS.guardMaxAheadSeconds`), otherwise `invalid_input`.

- Idempotent: the same level, reason and until as stored returns the stored state unchanged (same
  `set_at`). Anything else replaces it (last writer wins; the dashboard is the only writer).
- Persisted in the app's own Durable Object storage (not D1, not in backups). Losing it reads as
  `normal`, the safe default.
- Auto-expiry: the effective level is `shed` only while `now < until`; no alarm is needed. An expired or
  normal guard reads `{level: "normal", reason: null, until: null, set_at: null, deferred: []}`.
- `deferred` lists the job codes that shed defers in this app. **Shed never stops** ingest, parsing,
  webhook intake, delivery or its retries, processing of real mail, the canary,
  schedule-keeping alarms, integrity repair, the daily reminder/digest or alert evaluation. Each deferred
  job still runs when its own bound is reached (a guard renewed forever cannot starve it), and the bound
  covers the whole job: once due, a job that works in pages or batches keeps its normal cadence until
  it has caught up, and only that complete run restarts its bound. The per-job table with reasons is in
  `IMPLEMENTATION.md`.

### `startCanary({run_id})` → `StartCanaryResult` (Mail Hero)

Creates one synthetic canary message (fixed text, `syntheticCanaryMail()` in `pipeline.ts`) and its
`mail.received.v1` delivery to the **current default endpoint**, carrying the top-level
`"canary": {"run_id": ...}` marker (`contracts/mail-received-v1`). It uses the synthetic connection-test
path and the normal delivery path: frozen bytes, authentication, rate limits, retries and backoff.

- Idempotent per `run_id`: a second call returns the same `event_id` with `queued`, even if sending has
  been paused or maintenance turned on since (the one-row lookup runs before any other check).
- Nothing is queued silently. When sending would be held, nothing is created and the call returns
  `paused` with `send_paused` (`FORCE_SEND_PAUSED` or a `pause_sending` hold), `settings_paused` (owner
  switch), `endpoint_paused` (endpoint paused or archived) or `endpoint_blocked` (current revision blocked). When
  it cannot run: `unavailable` with `maintenance`, `backup_active` (a backup snapshot holds writes),
  `no_endpoint` (archive mode or no current endpoint) or `capacity`. These may be retried with the same
  `run_id`.
- `run_id`: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; recommended `canary-YYYY-MM-DD` (UTC), one run a day.
- Mail Hero cannot know whether the endpoint honours `canary`. Only call it when the consumer's
  `status().capabilities` contains `canary_consumer` (Todofy) or the endpoint is known to honour it.

### `canaryDelivery(eventId)` → `CanaryDelivery` (Mail Hero)

The delivery state of a canary event: `pending` (waiting or retrying; `error_code` is the last delivery
error such as `http_503`), `paused` (held: a pause, maintenance, or a block of the event's endpoint
revision that is not yet due for a recheck, the same holds that make `startCanary` answer `paused` and
the owner UI show the delivery paused; `error_code` is then the block code, e.g. `http_401`; a held run
is not a pipeline failure), `delivered` (`delivered_at`; the consumer
durably took it over), `failed` (`error_code`, e.g. `http_400`, `retry_window_expired`), or `unknown`
(no canary delivery has this ID; a real mail's event ID also reads `unknown`). `attempts` counts HTTP
attempts; `last_http_status` is the latest attempt's status when there was a response.

### `canaryResult(eventId)` → `CanaryResult` (Todofy)

What Todofy did with the canary: `not_seen` (no canary event with this ID; a real mail's event ID also
reads `not_seen`), `processing` (taken over, not finished; `waiting_code` `processing_paused`,
`maintenance`, `backup_active` or `retry_wait` when it is held, which is reported and never turned into a
failure), `ok` (the summary call answered and the result passed Todofy's validation; `completed_at`) or
`failed` (`completed_at`, `error_code` from Todofy's vocabulary, e.g. `llm_quota`,
`llm_budget_exhausted`). A canary never reaches Tasks, reports, the attention list or the reminder.

## Operation runs (`ops.catalog.v1`)

An app with capability `op_catalog` also implements `OpCatalogService` of
[`proto/ops/catalog/v1/op_catalog.proto`](../../proto/ops/catalog/v1/op_catalog.proto) on its `Ops` entrypoint, with the
same wire codec and content rule: `runOp(input)` (`RunOpInput` → `OpRun`) starts a run of one of the app's own
operations, `getOpRun(runId)` (positional) reads it later. A run is idempotent per `run_id` while the app keeps it (a
refused one for a shorter time): the same input answers the same run, a refused one included; another input is
`refused` with `run_id_reused` and the recorded run is unchanged.
`state` is `queued`, `running`, `succeeded`, `failed` or `refused` (never started; `code` says why, for example
`unknown_op`). Both methods reject with the `ErrorCode`s above; `getOpRun` also with `not_found` when the app has no
such run (it never started one, or it forgot it after its retention).

What an app offers is declared in its `app.toml` `[[operations]]` ([service catalog](../../docs/service-catalog.md#operations)):
id, Chinese title and description, tier (T1 or T2; T3 never enters the catalog), undo, timed bound, target kind, the
app's own daily limit, the callers it accepts, per-run cost caps and the signals a run causes. The catalog generates
them into Home's registry, and the app's own test holds them equal to its code. Home's client
(`dashboard/worker/src/op-catalog-client.ts`) calls only an app whose last status has `op_catalog`, only for an
operation the registry declares, never with an input the declaration contradicts, and keeps `getOpRun`'s `not_found`.
The guard is declared there too, as the operation `shed` of every guard-capable app: Home reaches it through
`setGuard`, never as a run. A VPS app declares no operation: Home has no command path to the VPS.

A T1 operation keeps this contract's conditions: it ends by itself or is harmless to repeat; it never stops ingest,
parsing, webhook intake, delivery or its retries, or real processing (as a shed never does), though while it runs it
may make parsing, delivery or owner writes wait within the bound its declaration states, intake going on, as
`backup_now`'s write lease of at most 30 minutes does; it has no business side effect (as the canary has none); and it
changes no mode a deployment variable sets. An operation that would break one of them is T2, and
so is one whose effect is to pause intake, delivery or processing, even one that expires. Home
runs a T1 operation for the ops agent only under the policy's rule for the item, and a T2 one only once the owner
approved it (through `/ops-owner` with the option's fingerprint and a one-time token, or on Home), never on the
agent's word ([dashboard design §14](../../dashboard/docs/design.md#14-guardrails)); the app still performs every run
itself.

An operation declared `undo = "expires"` names an `until` in every run: none, or a target it does not take, is
refused `invalid_argument`, and one beyond its `until_max_hours` `until_too_far`. A run whose `until` is after the app's
clock sets the effect until then, in place of the one in force; a run whose `until` is at or before the app's clock
ends it now (counter `ended`, 1 when one was in force). Either is `succeeded` at once, a setting one with
`effect_until`. A finished run is never rewritten, so the effect in force is the latest succeeded run's. A
deployment variable stays the hard bound such an effect only adds to; the rules are in IMPLEMENTATION.md §1.

| App | Operations | Writes |
| --- | --- | --- |
| Mail Hero | `backup_now` (no target, no until); `retry_failed_deliveries` (no target, no until) | its run ledger (coordinator SQLite); for `backup_now`, one native backup snapshot, which holds Mail Hero's write lease for up to 30 minutes: parsing, delivery and owner writes wait, intake continues; for `retry_failed_deliveries`, at most 20 failed deliveries a retry may fix set pending in D1 as the owner's single retry (same event ID, frozen payload and revision), and their delivery jobs (coordinator SQLite); nothing pauses, but a 404, 405 or redirect in answer blocks the default target's revision until its automatic recheck (6 h), as the owner's retry does; like any route block, it stays blocked until the owner lifts it once its eight automatic rechecks are used up, and a run never starts on that last recheck |
| Mail Hero | `pause_sending` (until within 24 h, no target) | its run ledger and the hold's row (coordinator SQLite, never D1 or a backup): consumer delivery waits as under `FORCE_SEND_PAUSED` until the until, intake, parsing and archiving continue |
| Todofy | `retry_stuck_events` (no target, no until) | its run ledger (TodofyCore SQLite `op_runs`) and one more summary attempt, each in an alarm invocation no due mail needs, for at most ten real mails whose automatic retries stopped after a model failure, the least recently written first; a failed or lost attempt puts the mail back in `failed_summary`; model spend is capped per run, and the attempts spend from the day's Gemini token budget only until the day has used half of it, so new mail keeps the rest; nothing pauses |
| Todofy | `pause_processing` (until within 24 h, no target) | its run ledger and the hold's row (TodofyCore SQLite): summaries wait as under `PROCESSING_PAUSED` until the until, intake continues |
| Watch | `backup_now` (no target, no until) | its run ledger (WatchState SQLite `op_runs`) and one manual backup of every table and referenced evidence object in its `BACKUPS` bucket (manifest `"trigger": "manual"`; only the newest manual one is kept beside the 30 scheduled ones), which the next alarm step starts; from then until its job ends, usually seconds, the scheduler (scheduled checks, notifications to Tasks, the sweep) and every owner and WatchApi write wait (`BACKUP_RUNNING`); Home's `setGuard` and the ledger's rows go through |
| Watch | `pause_checks` (until within 24 h, no target) | its run ledger and three `meta` rows (WatchState SQLite, in the daily backup like the guard): every scheduled check and confirmation waits until the until; the owner's checks, notifications, the sweep and backups continue, and no watch changes |
| mailsort | `backup_now` (no target, no until) | its run ledger (MailsortState SQLite `op_runs`) and one manual backup of every table under `backups/<job start>/` in its `BACKUPS` bucket (manifest `"trigger": "manual"`; `latest.json` then points at it; only the newest manual one is kept beside the 30 scheduled ones), which the next Alarm step starts; while it copies, usually within a minute and at most 30 minutes, the pipeline waits (no Gmail sync, model request or label write); owner edits go on |
| mailsort | `mode_off`, `mode_live` (no target, no until; undone by hand; `mode_live` `via` `owner_home` only) | its run ledger and the owner's mode in the settings row, as the settings write it; the mode in force stays at most the deployment's `MODE` (`mode_live` refused `mode_limited` below live) |
| the links app | `backup_now` (no target, no until) | its run ledger (LinksBackup SQLite) and one manual backup into its backup bucket, the daily backup's own steps (manifest metadata `trigger: manual`; only the newest manual one is kept beside the 30 scheduled ones): nothing pauses, redirects and owner edits go on |
| recall | `archive_sync_now` (no target, no until) | its run ledger (RecallState SQLite `op_runs`) and the archive's next Dropbox pass at once, past recall's own backoff after failures but never a wait Dropbox asked for; the passes keep their bounds and write only what waits, and the run fails with the first failing pass's code; captures, searches and owner edits go on, uploads wait while each pass runs, nothing at Dropbox is deleted or moved, and the daily alarm keeps its hour |
| recall | `pause_capture` (until within 12 h, no target) | its run ledger and three meta rows (RecallState SQLite): uploads are answered as taken and nothing of them is kept until the until, so what is captured meanwhile is lost; search, edits and the archive continue |
| Tasks | `backup_now` (no target, no until) | its run ledger (TaskJobs SQLite) and one manual D1 backup in its own bucket under `backups/<job start>/` (manifest `"trigger": "manual"`; `latest.json` then points at it; only the newest manual one is kept beside the daily ones); nothing pauses, owner edits continue |
| Tasks | `backup_verify` (no target, no until) | its run ledger (TaskJobs SQLite) and its last result (the jobs object's storage, never in a backup); it reads its newest backup back from `tasks-backups` and writes nothing there; nothing pauses, but `backup_now` is `busy` while it runs |
| Personal MCP | `backup_now` (no target, no until) | its run ledger (SubscriptionStore SQLite, which the daily backup holds) and one manual backup in its own bucket, of which only the newest is kept beside the scheduled ones; nothing pauses: tool calls, subscriptions and deliveries go on, and a scheduled backup that falls due waits for it |
| Personal MCP | `backup_verify` (no target, no until) | its run ledger (SubscriptionStore SQLite) and its last result (the store's KV `verify`, which no backup holds); it reads its newest backup back from its `BACKUPS` bucket and writes nothing there; nothing pauses, but `backup_now` is `busy` while it runs |
| Storage | `scan_sizes` (no target, no until); `restore_trash` (target `<namespace>:<manifest id>`, `via` `owner_home` only) | its run ledger (StorageState SQLite) and the namespace totals of the quota, which a successful object scan sets; `restore_trash` moves a batch that a rolling-retention plan put in the namespace's trash back before its 14 days end |
| Model Router | `backup_now` (no target, no until) | its run ledger (RouterEngine SQLite `op_runs`) and one manual copy of the request log and retained bodies under `backups/<job start>/` in `BACKUPS` (manifest `"trigger": "manual"`), of which only the newest is kept beside the daily ones, until it is older than the oldest of them; inference goes on; a daily copy that comes due waits until it ends |
| Model Router | `pause_background_callers` (until within 24 h, no target) | its run ledger and the pause's row (RouterEngine SQLite): new calls of the non-interactive callers are answered `UNAVAILABLE` until the until; the owner's console, running calls and conversation closes continue |

Each app's rules and bounds are in [`IMPLEMENTATION.md`](IMPLEMENTATION.md).

## Daily canary, end to end (for the dashboard)

1. `TODOFY.status()`; skip the run (report `canary_skipped`) unless `capabilities` has `canary_consumer`.
2. `MAIL_HERO.startCanary({run_id: "canary-" + UTC date})`. `paused`/`unavailable`: report it with its
   reason; do not treat it as a pipeline failure.
3. After about 15 minutes, `MAIL_HERO.canaryDelivery(event_id)`, then (once delivered)
   `TODOFY.canaryResult(event_id)`. Poll a few times at most (for example every 15 minutes for 2 hours).
4. Classify: `delivered` + `ok` is healthy; `pending` past the deadline, `failed`, or `delivered` +
   `failed`/`not_seen` becomes a report item; `paused`/`processing` with a `waiting_code` is a held run,
   not a failure.

## Versioning and bounds

- Additive changes stay `ops-v1`: new optional output fields, new signal/counter/capability codes, new
  codes of the open lists `reason`/`waiting_code`, new `error_code`s documented here, and a new app. `OpsStatus.app`
  names no app (the format `AppName`, since 2026-10-27; an open list from 2026-10-01): a dashboard reads a status
  naming an app it was built without, and keeps only the answer of the app whose binding it called, so a new app
  needs its `Ops` entrypoint and the dashboard's binding to it, and no change here. They land in `ops.proto`
  together with the regenerated schema (`bazel run //proto:write_schemas`) and fixtures in one change;
  `buf breaking` and the wire profile check (`proto/tools/profile_breaking.py`) refuse a change that
  would alter the bytes of an existing field. Consumers ignore unknown fields and show unknown codes
  generically.
- Anything else (a removed or retyped field, a changed meaning, a new required input) is `ops-v2`: a new
  entrypoint class `OpsV2` and a new directory, served next to `Ops` until the dashboard moved. That includes
  a new value of any enum ops-v1 writes (`Health`, `Severity`, `GuardLevel`, each `State`): they are closed
  (`(common.wire.v1.closed)`), because the dashboard branches on every value, so every reader refuses an
  unknown one and `profile_breaking.py` refuses the change (`PROFILE_ENUM_CLOSED`). A changed value rule of an
  output (a format, a bound, a closed list) is refused too (`PROFILE_RULE_SAME`): older dashboards read newer
  apps' answers with the older rules and the other way round. Every REQUIRED enum and message is `non_null`:
  never null on the wire, on any read or write.
- `mail.received.v1`'s optional `canary` marker is part of that contract (`contracts/mail-received-v1`).

| Bound | Value |
| --- | --- |
| Guard `until` ahead of now | ≤ 36 h |
| Signals / metrics per signal or item / modes / counters / capabilities / credentials | ≤ 16 / 12 / 12 / 32 / 16 / 16 |
| `status()` polling | ≥ 10 min apart |
| D1 statements per call | `status()` Mail Hero ≤ 6, Todofy ≤ 5; `canaryDelivery`/`canaryResult` 1; `setGuard` 0; `startCanary` ≤ 2 reads, plus the synthetic delivery's writes when queued; Mail Hero and Todofy `runOp` ≤ 1 read, plus one write for Mail Hero's `retry_failed_deliveries`, `getOpRun` 0 |

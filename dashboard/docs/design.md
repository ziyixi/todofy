# Home dashboard: current design

Home is the owner's launcher and operational view. It reads application Ops contracts, Cloudflare usage and
resource/configuration observations; its scheduled work applies quota guards, advances a synthetic delivery canary
and keeps an operational digest of current warnings for its pages and the personal MCP. It imports shared contracts,
proto runtimes and packages, never another application's implementation.

Current bindings and static production configuration are in [`../wrangler.toml`](../wrangler.toml). Application
manifests, `registry.ts`, generated inventory and drift-desired metadata define the monitored graph. This document
covers runtime behavior; [setup](setup.md), [quota configuration](limits.md) and [verification](verification.md)
cover their separate responsibilities. [Dashboard state and operations](../../docs/dashboard-state.md) defines the
owner-facing meanings of Newsletter evidence, service controls and resource registration.

## 1. Layout and ownership

| Source | Responsibility |
| --- | --- |
| `worker/src/index.ts`, `http.ts` | Thin fetch/scheduled handlers; the owner surface is the service kit's `ownerService` ([worker-kit](../../packages/worker-kit/README.md)): login, mutation-header checks and HTTP transcoding |
| `worker/src/api.ts` | One handler for each rpc of the owner API |
| `worker/src/index.ts` `HomeUiApi` | The pages' API for the entry programs call ([programs](../../tools/programs/README.md)); the owner's decisions, the passkeys and whatever opens more stay on the page (`EFFECT_PAGE_ONLY`) |
| `faults/` | The real Worker while what it calls is silent, slow, failing or wrong ([service kit](../../docs/service-kit.md#tests-with-faults)) |
| `worker/src/state.ts`, `state-store.ts`, `state-views.ts`, `state-overview.ts`, `state-tick.ts` | SQLite HomeState (its RPC methods; its tables; its views; its tick and queue steps), serialized operations, persisted observations and receipts |
| `worker/src/backup.ts`, `restore.ts` | HomeState's daily backup to its own bucket and a restore into an empty store ([backup](backup.md)) |
| `worker/src/ops-client.ts` | Generated service calls, timeout/error mapping and wire validation |
| `worker/src/assistant-records.ts`, `requests.ts` | What the pages of §6.1 and §6.2 read from Personal MCP and the trace store, kept nowhere |
| `worker/src/op-catalog-client.ts` | The operation queue (`op-queue.ts`) calls this client to start and check the registry’s ops.catalog.v1 operations (§12) |
| `worker/src/registry.ts`, `registry-flows.ts`, `registry-operations.ts`, `registry-jobs.ts`, `registry-types.ts`, `registry-view.ts`, `registry-check.ts` | Entries, Workers, resources, flow stages, the apps' operations and jobs, and their validation |
| `worker/src/usage.ts`, `discovery.ts`, `probe.ts`, `drift.ts`, `github-actions.ts`, `infra-changes.ts` | Bounded provider reads and normalized observations (§4) |
| `worker/src/usage-carry.ts` | The last storage readings, kept while a new answer has none (§4) |
| `worker/src/usage-history.ts` | The usage history: each quota line's days, the windows of expected usage, the anomalies and the exhaustion forecasts (§20) |
| `worker/src/guard.ts`, `canary.ts`, `digest.ts`, `attention-state.ts` | Decisions, state machines and reminder disposition |
| `worker/src/signal-cards.ts`, `registry-signals.ts` | Every error's card, generated from the apps' `app.toml` ([Signals](../../docs/service-catalog.md#signals)), and how one is looked up; a test fails on a code Home raises without a card |
| `worker/src/items/` | The incident inbox: its tables and value checks, store, projection, state machine, what a card makes of an item, audit and brief builder (§11) |
| `worker/src/not-yet.ts`, `repair-root.ts` | What was never set up is not broken (§11); where a repair most likely starts (§14) |
| `worker/src/ops-policy.ts` | What Home and the repair run may do by themselves: strict reader of the compiled policy, registry cross-check, effective switches (§13) |
| `worker/src/settings.ts`, `private-signals.ts` | D1 settings: the last policy and the last cards of the private apps HomeState accepted (§13) |
| `worker/src/guardrails/`, `op-queue.ts` | Every write on the inbox, the tickets, the wake, the switches and caps, and the queue that runs the accepted operations (§14, §15) |
| `worker/src/ops-agent.ts`, `ops-report.ts`, `ops-calls.ts` | OpsAgentApi and OpsReportApi, and what HomeState answers them (§16) |
| `worker/src/views.ts`, `evaluate.ts`, `idl.ts` | Current view evaluation, typed wire output and IDL-derived bounds |
| `web/` | Chinese owner UI, generated client and same-origin transport |
| `proto/dashboard/ui/v1`, `proto/dashboard/mcp/v1`, `proto/dashboard/ops/v1` | Owner API, private cached-read contract, and the ops entrypoints' contract |

Tool versions and workspace dependencies come from the root locks and Bazel module. Worker and UI consume
`@ziyixi/proto` and `@ziyixi/edge-auth` through declared workspace/Bazel dependencies.

## 2. Configuration and observations

Home has one SQLite-backed Durable Object, HomeState instance `home-v1`, static assets and a half-hour cron. Its one D1
database (`DB`) holds the ops policy and the private apps' cards (§13). Its R2 bucket, `home-backups` (`BACKUPS`), holds HomeState's
own backups. Ops bindings address each producer's named entrypoint; Home binds no Tasks entry that creates tasks. The website relay has a separate WebsiteSync contract, Personal MCP a read-only AssistantRecords (§6.1) and the trace
store a read-only TracesApi (§6.2). Fleet projects
VPS observations; Home does not command a VPS or use business APIs to infer success.

`app.toml` names every service Home calls with its limits; the ops ones are generated from the apps' entries. HomeState
runs one tick, one Alarm step and one write at a time, so it waits at most 30 s for its bucket and 5 s for the pushed
settings: one store or app that never answers delays a tick and stops nothing else.

Static host, issuer, audience, account and schedule configuration belongs to Wrangler. The existing deployment
wrapper supplies validated operational switches, private identity values, the read-only analytics credential and
build identity. `CANARY_ENABLED=false` starts no new canary. Malformed switch input never starts one.
`DEV_AUTH_BYPASS` and `DEV_NOW` are local/test-only, absent from production configuration.

Registry entries own their tile/status sources; a signal's card names its flow stage, and stages
claim their counters. A stage may be unmonitored without making the flow healthy. Public probes use fixed registered paths, manual redirects and
status/media-type checks; Access login redirects cannot satisfy a public probe. The shipped UI receives public
registry data at runtime, not probe URLs, binding names or provider credentials in its bundle.

Current account inventory comes from REST observations, including idle Workers. Analytics-only retired scripts
remain historical usage, not current undeclared resources. Registry/inventory validation rejects missing ownership,
duplicate identities, invalid references and excess outbound work. Adding a producer updates its manifest/bindings,
registry and generated registration data in the same change; it does not add a CI path map.

## 3. State and serialization

HomeState creates its versioned SQLite schema in `blockConcurrencyWhile`. Times are epoch milliseconds.

| State | Contents and bound |
| --- | --- |
| `state` documents | Latest per-source observations, usage/discovery/probes/drift, GitHub Actions (§4.1), automatic guard and per-app overrides, digest, request log and revision; each JSON row at most 65,536 characters |
| `guard_applied` | Last input, successful acknowledgement and failure state per registered guarded producer |
| `canary_runs` | At most one active run; one scheduled and three manual starts per UTC day; history retained 60 days, with indexed active/latest lookups |
| `item_since` | First observation of active reminder conditions; inactive keys are removed |
| `attention_occurrences` | At most 256 reminder-control records, with occurrence identity, etag and disposition |
| `website_sync_requests` | Permanent indexed UUID receipts, answers bounded to 4,096 characters; uncertainty must never expire into another dispatch |
| `ops_items`, `ops_audit` | The incident inbox (§11): at most 1,024 items, recovered closed and harmless ones and audit rows kept as long as the policy says (§13) |
| `ops_runs`, `ops_requests`, `ops_fix_locks` | The guardrails (§14): the operation ledger kept as long as the audit (each run with its dispatch by the operation queue, §15); 1,024 request ids for two days; one repair lock per item |
| `usage_days`, `usage_windows` | The usage history (§20): each quota line's UTC days for 400 days; at most 16 windows of expected usage, kept 35 days after their end |
| `status_days` | The status history (§21): one row per UTC day with every entry's level at each half-hour tick, kept 90 days |

HomeState's Alarm prunes the inbox, the guardrails, the usage history (§20) and the status history (§21), backs every table up daily into
`home-backups`, checks the newest backup while a `backup_verify` runs, copies the newest complete backup into Dropbox
through Storage's `BackupObjects`, runs a restore, wakes the repair run (§14) and runs the operation queue (§15), in bounded steps
through the same serialized chain; it arms itself for whichever is due first, and a tick arms a lost one (and one
armed later than that). The KV holds only the backup's, a verification's, the second copy's and a restore's own
state. While a restore is unfinished, every call but GetBackupStatus and RestoreBackup is refused (`RESTORE_RUNNING`)
and ticks do nothing. Details and hazards are in [backup](backup.md).

Ordinary successful mutation answers retain the newest 16 request IDs for 24 hours. Method/input identity prevents
reusing a UUID for a different action. Website dispatch receipts use their separate permanent table, including an
uncertain first result. Restarts retain these identities; no page read silently starts another operation. A switch of
the Cloudflare plan keeps only the plan it chose: its answer is the whole Cloudflare view, too large for the log, so a
repeat answers the view as it is then.

Ticks, refreshes and mutations run through one in-memory promise chain. Read-only views use the same serialized
state boundary. Each decision receives an explicit clock; cron uses scheduled time and bypassed local requests may
use `DEV_NOW`. A cron retry within ten minutes of a completed tick is skipped.

## 4. Tick and source reads

A tick polls due statuses/probes, updates usage, reads a few GitHub Actions workflows in turn and every failing one (§4.1), the merges of one watched path (§4.2) and one read of the production ledger (§4.4), applies guards, advances
the canary, updates the digest, goes through the inbox by the cards (§11) and prunes bounded history. It never calls R2: only the Alarm backs HomeState up. Each Ops request has a ten-second timeout; GraphQL has fifteen seconds. `outboundPerTick()` derives
the ceiling from the registry, including bounded drift work; runtime tests enforce it.

Ops statuses are attempted at most once per ten minutes across cron, refresh and manual actions. Results are
leniently decoded with the shared codec and stored only as declared wire fields. Oversized results above 32 KiB are refused. Unknown fields are dropped;
unknown open-list codes remain readable, while invalid values and unknown closed-enum states fail as
`invalid_output`. Inputs are checked strictly before transmission. Failures become bounded codes, never remote
text. One failed source does not erase another source's evidence.

The frozen [reviewed query](../worker/test/fixtures/usage-query-reviewed.graphql) is what `usage.test.ts` compares the
runtime query with, verbatim after whitespace normalization. Each dataset's row cap (`limit`) stays above the account's
Workers, databases, object classes and buckets (R2 operations are one row per bucket and action, free actions
included). Only `limit` values grow as the account adds resources and rows stay unordered; no `orderBy` was added
because none was checked on the live account. A dataset that fills its cap is still shown as a lower bound.
This preserves a reviewed reference, not a new live-account verification; current execution is in `usage.ts`.

Usage is one GraphQL query per tick, and at most once per minute on an owner refresh. Non-200/error/malformed,
oversized or timed-out answers retain the previous successful rows and record failure separately. Usage is fresh
only for the current UTC day and within 90 minutes. A missing credential is `not_configured`, not zero usage.
Cloudflare's storage datasets hold no row for a UTC day until its first sample, hours into it. Until then
`worker/src/usage-carry.ts` keeps the last D1, Durable Object and R2 sizes, and `QuotaRow.measured_at` says when they
were read; the page shows that time beside them.
Daily/monthly projections are labeled straight-line estimates and suppressed near the period's start; storage is
not projected. Mapping and configured allowances are in [limits.md](limits.md).

### 4.1 GitHub Actions on main

With the optional Worker secret `GITHUB_ACTIONS_TOKEN` (a fine-grained, read-only token: Actions read on this repository
only; the GitHub secret `DASHBOARD_GITHUB_ACTIONS_TOKEN`, [setup](setup.md)) and `GITHUB_REPOSITORY` (wrangler.toml, from `config/cloud.toml`), each tick makes up to
`ACTIONS_READS_PER_TICK` (six) GETs of GitHub's REST API: the latest runs on `main` (listed without a status filter,
whose listing GitHub fills 25 minutes or more late; Home keeps the completed ones) of the workflow Home read
least recently (or the workflows' states, below), then the failing ones again, then more workflows in turn with the
reads left, so the whole list is read every few ticks (three with fourteen workflows and none failing). Which workflows those are comes from the list of every workflow of both
repositories, [`config/github-workflows.toml`](../../config/github-workflows.toml) (rule WORKFLOW): the entries with
`watch = "home"`, bundled as [`actions-workflows.json`](../worker/src/actions-workflows.json) by
`.github/scripts/github_workflows.py`, whose test fails when the list and the workflow files or the bundled copy differ.
They are the workflows that run on `main` by themselves (a push, a schedule, another workflow's run) and that no
workflow read here watches already (a failed private lane run fails the reconcile); a dispatched one is watched by
whoever dispatched it, and the website's release is the relay's evidence. Up to `ACTIONS_REREADS_MAX` (five) workflows
whose kept run failed, those read least recently, are read again on each tick right after the read in turn, so a
failure that a later run fixed recovers within a tick or two; the reads left go on in turn, so a new failure or a missed
schedule shows within a few ticks too. A failed run a read finds has its jobs read once
([`run-jobs.ts`](../worker/src/run-jobs.ts)), and so has a cancelled one that may have reached a time limit (below), at
most `ACTIONS_JOB_READS_MAX` (two) a tick; so a tick makes at most
`ACTIONS_CALLS_PER_TICK` (eight) GETs, in `outboundPerTick()`. A failed read ends the tick's reads, but one of jobs only
leaves them unknown until the workflow's next read. Only the runs GitHub starts by itself (`push`,
`schedule`, `workflow_run`) count, and a run of theirs that someone dispatches is neither a failure nor a recovery; an
entry with `events` (the private operations: `schedule`) is read for that event's runs only. The one exception is a
dispatch by a workflow's own job token (`github-actions[bot]`): the reconcile check that Deploy starts after
an apply that changed something, which no person starts and which shows the account converged. Of an answer, read up to
1 MiB (up to 30 recent runs to look past skipped reconcile triggers) without following redirects, Home keeps per workflow its id, the
newest decisive run's id, its conclusion code and time, while it failed when the failures began, when GitHub last
started one of its runs (any conclusion) and when Home first read it, and of a failed run how many jobs failed and the
names of the first three with the step each failed at; never a title, log, URL or other text, and no URL from it is
followed. A cancelled, skipped or other undecided run is passed over for the conclusion, and so is a page
whose newest decisive run is older than the one kept: that run is being re-run, which keeps its id but leaves the
completed runs until it ends.

While a workflow's latest decisive run failed (`failure`, `timed_out`, `startup_failure`), the digest has its own code
`actions_<name>_failed` (`name` from the list; warning, source `dashboard`, metrics the conclusion as 1, `run_id`,
`workflow_id` and `jobs_failed`; `since` the first failure after the last success, which a failed re-run keeps), until a
later run succeeds. Its item names the failed jobs and steps (`failed_job`, `failed_step`, `failed_job_2` …), so the
place is known without opening GitHub.

GitHub cancels a job that reaches its `timeout-minutes` and calls the whole run cancelled, as it does when a person or a
newer run stops it. The jobs tell them apart: one that ran on its machine for just over its own limit (`limit_minutes`
in the bundled copy, by the job's name) was ended by it. Such a run counts as `timed_out`, and its item names that job
first; any other cancelled run is passed over and not asked about again, and a run out of time is found behind it. Deploy starts the failed jobs of a run out of time
again once ([CI/CD](../../docs/ci-cd.md)), and a success then closes the item.

A cancellation on a runner, even of a gate, rules out a run failing only for lack of a machine.
A run that failed only because GitHub found no machine for a job (it cancels such a job after about 15 minutes, before
its first step; a gate that fails after it counts as its consequence) is no failure of the workflow. While that is a
workflow's latest decisive run, the digest has one `actions_no_runner` warning instead (`workflows_waiting`,
`waiting_hours` the longest wait, each one's `<name>_waiting_hours`; `since` the end of the first run in a row that got
none), and Deploy runs the failed jobs again every hour or two for three days ([CI/CD](../../docs/ci-cd.md)). It ends
when a run gets its machine: that one succeeds, or fails under its own code. An open `actions_<name>_failed` item stays
open meanwhile, unless every failed run since the last success turned out to have had no machine.

A scheduled workflow whose last run that GitHub started by itself (or that Deploy dispatched with its job token after
GitHub skipped the schedule, [CI/CD](../../docs/ci-cd.md); or, never seen to run, Home's first read of it) is older
than its `overdue_hours` raises one `actions_schedule_missed` warning (`workflows_overdue` and each one's
`<name>_hours`; `since` when the first became overdue) until reads find each started again: GitHub starts scheduled runs
hours late on this repository and drops some, so the bounds are at least a day. Once every workflow's runs were read,
the tick's read in turn lists the repository's workflows every six hours instead, keeping only which of the list's
public workflows that run by themselves are not `active` (or not listed): while one is, the digest has one
`actions_workflow_disabled` warning (`workflows_disabled`), until a later listing finds them all enabled. The private
repository's scheduled workflows are not read (the token reads this repository only): what Home knows of their last runs
is what the newest private release receipt in the ledger (§4.4) says, as old as that release. So one counts as overdue,
here and on 发布, only when a receipt written after its bound had passed still names the older run; when its bound
passes after the newest receipt was written, 发布 shows it as unknown and nothing is raised. The weekly
[branch hygiene](../../docs/branch-hygiene.md) run checks their last runs. A failed read
(an HTTP error, a rate limit, a timeout, an oversized or malformed answer) waits a tick, then twice as long each time up to 12 hours, and at least as long as a rate limit asks; from the
second in a row the digest has one `actions_unavailable` warning (`consecutive_failures`, `http_status`, `rate_limited`)
until a read succeeds. Without the token nothing is read or reported (`not_configured`), and what an earlier token read
is dropped, so a failure it saw is no longer reported but not taken as recovered either.

A repair ticket (§14) of such an item starts at the workflow's file (`.github/workflows/<file>`, the directory for the
schedule, disabled and no-machine warnings). The repair run reads the failed run's log at the job and step the item
names. It never runs a workflow again itself.

### 4.2 CI and infrastructure merges

With the same token and repository, a tick makes at most one more GET (`CHANGES_CALLS_PER_TICK`, in `outboundPerTick()`):
the commits on `main` of the last eight days under one watched path of [`infra-changes.ts`](../worker/src/infra-changes.ts)
(`.github/workflows`, `.github/actions`, `infra`, `platform`, the `private` pin, `tools/cloud-release`,
`tools/flux-release`, `tools/cloud-config`, `mailsort`), of those not read for two hours the one tried least
recently (a path whose reads keep failing waits behind the others instead of holding them back), at most 50 a read. The
repository is public, so listing its commits needs no further permission. Of an answer, read up to 2 MiB without
following redirects (each listed commit carries its whole message, and a squash merge's is its pull request's
description: a full page of the workflows measured about 330 KiB), Home keeps per commit its SHA, its commit time, the pull
request its first line names (` (#123)` at its end, a squash merge, or `Merge pull request #123` at its start) and the
watched areas it changed (`areas`: `workflows`, `actions`, `infra`, `cluster`; `more_areas`: `private`, `release` for
either release tool, `cloud_config`, `mailbox`);
never a message, an author or a URL. Commits are kept eight days (a day longer than the brief's longest window), at most 200. A full page marks its path truncated; a
failed read waits as §4.1's do.

It is information, never a warning: the digest has no item for it. The brief lists the window's merges (§11,
`infra_changes`), `unavailable` after two failed reads in a row, or two of one path (the other paths' reads succeed
between its tries), or while a path is unread for 12 hours, `not_configured`
without the token.

### 4.4 Production ledger for 发布

The Deploy state workflow records what production runs on the repository's `deploy-state` branch
([CI/CD](../../docs/ci-cd.md#desired-and-observed-state), `tools/deploy-state`): `checks.json` (main's newest decided
CI run with each unit's deploy job, a newer run still going, the newest reconcile and Infra apply, Deploy's newest apply of its own),
`desired.json` (what Deploy releases toward: per unit the commit it asks for and Deploy's verdict, whether the
controller is on, the green run it folds), `releases.json` (each unit's verified source commit and a newer receipt not
verified), `variables.json` (each Actions variable against `config/github-variables.toml`) and `history.json` (the
releases of the last two weeks, below). A tick makes at most one more GET with the same token and repository
(`RELEASES_CALLS_PER_TICK`, in `outboundPerTick()`, [`release-ledger.ts`](../worker/src/release-ledger.ts)): the raw
blob of the first of those files whose blob the branch's tree lists anew (`checks.json` first), else the branch's tree
once its last read is twenty minutes old. Ticks alone would show a change within one to five ticks (up to two hours
behind a branch Deploy writes every few minutes), so opening 发布 reads first when the tree's last read is over two
minutes old (`LEDGER_VIEW_FRESH_MS`): the tree, then each file whose blob changed, at most `RELEASES_CALLS_PER_VIEW`
(six) GETs in that request, outside the tick's budget. Of an answer, read up to
512 KiB without following redirects, Home keeps per file its blob SHA and, of its content, commit SHAs, run ids parsed
from the run links (never the links), times, conclusion, state and verdict codes, unit and variable names and the declared switch
values (a word, a number or an instant; a key's digest is not kept): never a URL or other text. A missing branch (404) is
kept as `missing`; a failed read, or a file not in the ledger's format, waits as §4.1's do.

It is information, never a warning: no item comes from it (a failed release fails its CI run, `actions_ci_failed`, and
the ledger's own failure is `actions_deploy_state_failed`) but a private workflow's overdue run (§4.1). GetReleasesView ([`releases-view.ts`](../worker/src/releases-view.ts))
judges each unit against the desired state Deploy releases toward and, in a ledger written while CI still deployed, main's
newest decided CI run: **stuck** when its deploy job there failed and it still runs another commit, or a newer receipt
failed; **converging** while a newer receipt is in progress, the desired state's verdict is `due` (Deploy releases it
until it runs that commit), or its deploy job succeeded and the ledger still names an older commit; **unknown** without a
verified release; **in sync** otherwise (a unit the run did not select keeps its release; `held` by an owner's hold
counts as in sync). Deploy judges `due` when it writes `desired.json`, before its own releases and the private lane
settle, and again only at its next record (GitHub delays and skips the hourly schedule), so a `due` unit whose newest
verified receipt is already the desired commit (verified at or after a dispatch that asked for it) has caught up and
counts as in sync, and as converged in the header. A private application goes by its row of the lane's newest receipt:
one it left `unchanged` is in sync and names no desired commit, since what the lane released asked nothing new of it.
Each unit carries the commit the desired state asks of it, and the view the controller, the green
run folded and how many units it names run what it asks. The infrastructure is in sync, drifted (the reconcile's comparison
succeeded and found drift) or without a verdict (the comparison itself failed, as when `main` moved on during it). The
read is `unavailable` after two failed reads in a row or six hours without a successful one, `reading` while a listed
file is still to be read.

**The last two weeks.** `history.json` ([`history.py`](../../tools/deploy-state/history.py)) lists each commit released
in the last fifteen days: when it was merged, when its checks ended and, per unit, when that unit first ran it and at
which attempt. Home keeps it apart from the ledger's document, which it would outgrow: one document per UTC day of a
commit's newest release (`release_history:<day>`), and a read writes only the days it changed
([`release-history.ts`](../worker/src/release-history.ts)). GetReleaseHistory answers up to 600 commits, the newest
release first, a private unit named by its catalogue entry as in GetReleasesView. The attempt comes from the failures
Deploy counted (`desired.json`): a failed release leaves no receipt.

**发布** (`#/releases`) puts this on one screen ([`ReleasesView.tsx`](../web/src/views/ReleasesView.tsx)): the facts (how
many units run what is asked for, today's releases, the usual time from merge to live), the steps the newest commit of
`main` has taken to production, each with its state, every unit's releases over fourteen of the owner's days, the
releases per day and how long each took from merge to live. A click on a unit, a day or a commit opens its window, and a
click inside it changes that window. Under the charts, one at a time, is what they are drawn from: each unit with the
commit it runs, when that was verified and how it compares with the desired one; the infrastructure with the newest
reconcile and applies; the private workflows; and the switches with the declared values. Commits and runs link to
GitHub. The page has no control of any kind: what is behind converges by itself or is a repair run's.

## 5. Scheduled decisions

### 5.3 Per-service guard

Only a registry-eligible producer whose successful status advertises `guard` receives writes. Each producer owns
which jobs a shed defers and their maximum delay ([ops adapter reference](../../contracts/ops-v1/IMPLEMENTATION.md)).
Each guarded entry declares the guard as its catalog operation `shed` (§12), which says the same in Chinese.

- Fresh complete trigger usage enters shed at actual usage of at least 80%, and holds at least 70% on the same UTC
  day. Comparisons use measured values, not rounded display percentages. Storage and Workers AI do not trigger.
- Automatic expiry is next UTC midnight plus one hour, within the contract's 36-hour bound. Monthly R2 operations
  can carry across midnight within the same month; daily rows cannot. A renewed monthly shed retains that margin.
- Without usable observations, an existing shed lasts only until its stored expiry; no new shed starts.
- A manual shed lasts 24 hours for that service. Manual normal suppresses its automatic shed until the next UTC
  midnight. Other producers retain their own decisions and acknowledgements.

Unchanged acknowledged input makes no call. Lost/expired producer state or a failed pending call causes a later
retry; normal is sent only to clear a known shed. A failure no longer relevant to the desired state is cleared.
The UI shows desired state and actual acknowledgement separately.

### 5.4 Delivery and processing canary

The canary covers Mail Hero webhook delivery, Todofy durable intake and the normal summary/validation step.
Mail Hero creates a pre-parsed synthetic event, so it does not cover source forwarding, Email Routing, ingest quota,
raw storage or MIME parsing. It never creates real Tasks work or enters real-mail reports/counters.

There is at most one active run. Scheduled identity is `canary-YYYY-MM-DD`; the first due tick starts it after
`CANARY_UTC_HOUR`. Manual starts are limited to three per UTC day and use unique run IDs. Start requires fresh
producer/consumer capability evidence. Mail Hero is idempotent per run ID; every retry keeps it.

| Phase | Progress | At the two-hour deadline |
| --- | --- | --- |
| starting | queued freezes event identity and enters delivering; pause/unavailable waits; invalid input fails | Known hold/missing status skips; an unresolved call error fails |
| delivering | delivered records its time and polls the consumer in that tick; failed/unknown delivery fails | Pending times out; paused skips; no response is unreachable |
| consuming | ok completes; explicit consumer failure fails; processing/not_seen waits | A known waiting code skips; otherwise timeout/not_seen/unreachable fails |

Each phase polls before applying its deadline. Stage, safe reason, attempts and timestamps remain observable.
A green result never proves another business path. With `CANARY_ENABLED=false`, queued delivery/consumer phases
continue toward a verdict; starting receives no more start attempts and becomes skipped. No missing-day failure
is invented. Re-enabling permits the day's scheduled run if none exists.

### 5.5 Digest

The digest is Home's list of the current conditions that cost the owner something, now or later (their cards' `loss`); it is never sent anywhere (Home sends no mail,
§5.6). Each tick, refresh,
guard override and plan switch rebuilds it from the stored observations. Items are deduplicated by source/code and
sorted by loss (what is missed now first), source and code; `since` comes from producer evidence or the first active observation. Codes,
numbers and times are the only content. `tick_stale` reports Home's own stopped ticks; `backup_stale` and
`backup_failed` report its own backup, `backup_verify_failed` its last failed verification, and
`second_copy_failed` and `second_copy_stale` its second copy ([backup](backup.md)); the `actions_*` warnings
report GitHub Actions on `main` (§4.1). `capability_unreported` (one per source, metrics `backup_unreported_hours`,
`second_copy_unreported_hours`, `restore_drill_unreported_days`) reports a capability an app declares in its app.toml
`[platform]` whose evidence a fresh status has not reported for longer than its deadline: a backup 26 hours, a second
copy 3 days, a restore drill 35 days. The evidence is generated from the declarations (worker/src/capability-report.ts,
region `capability-reports` of tools/service-catalog/catalog.py): the app's `last_backup_at`, `second_copy_at_ms` and
`restore_drill_age_hours`, or Storage's counters for what it runs for the app (a VPS backup job's
`vps_backup_age_hours` and `vps_copy_age_hours`, or `kv_backup_age_hours` and `kv_copy_age_hours` for the KV store's,
and `drill_<caller>_age_hours`); a private catalogue adds its apps' rows (`capabilities`, each from
one of its own entries whose probe Home reads as an ops-v1 status). Each digest run keeps a clock per declared capability in `state`
(`capability_watch`): it starts when a fresh status first lacks the evidence and stops when one reports it, and a status
older than an hour neither starts nor stops it, so a new declaration or a Home release waits a whole deadline before its
first item.

The attention strip and badges, the ops view's digest list (at most 20 undismissed items) and the attention
sequence of the private cached read (§9) use it; the personal MCP turns new occurrences into `service.attention`
events. Home creates no task in Tasks. The former daily task's fields stay in the owner API with neutral values
(`Digest.enabled` false, no last send, receipt or next due time; `HomeDigest` empty), so the wire shape is unchanged.

### 5.6 No mail

Home sends no mail (the owner, 2026-12-08). Its stopped ticks and what is broken show in the brief and on its pages.

## 6. Owner API and UI

[`DashboardUiService`](../../proto/dashboard/ui/v1/dashboard_ui_service.proto) is the route/shape/error authority.
The Worker verifies owner Access before the transcoder. Mutations require exact allowed Origin, a bounded nonempty
custom CSRF header (current clients send `1`) and JSON media type before reading their body. No CSRF cookie or signing
key is involved. Details and per-app policy are in [edge-auth](../../packages/edge-auth/SPEC.md#54-per-app-parameters).

| Surface | Behavior |
| --- | --- |
| `GET /api/v1/registry` | Isolate-cached registry; build/catalog ETag, no object call |
| `homeView`, `flowsView`, `cloudflareView`, `opsView` GETs | One cached HomeState projection with ETag/304 |
| Home/Cloudflare refresh methods | Separate rate-limited scopes; only due source reads |
| Guard override and canary run | Serialized, UUID-identified actions with explicit receipts |
| Attention dismiss/restore | Occurrence etag plus UUID; stale conditions return `ATTENTION_CHANGED` |
| Website sync request | Permanent first receipt; repeat looks up the same request, never dispatches twice |
| Backup status and restore | common.backup.v1's BackupService, beside DashboardUiService on the same paths: GetBackupStatus reads HomeState's own state (its second copy and last verification too); RestoreBackup fills only an empty HomeState ([backup](backup.md)) |
| Passkeys | GetPasskeyStatus; registration only in the deployment's window; an assertion answers a single-use proof for one purpose (§18) |
| Inbox pages | GetOpsInbox, ListOpsItems, GetOpsItem; DecideOpsItem, SetOpsSwitch, UndoOpsChange through the guardrails as `home`, each with its request id; a switch raised, an undo and the decisions §14 names take a passkey proof (§19) |
| Usage history | GetUsageHistory (one line's days, the windows, today's forecasts and anomalies); AddUsageWindow and EndUsageWindow, each with its request id (§20) |
| Storage recovery | RestoreStorageBatch queues a single batch after the owner confirms it on Home with a passkey (§19) |
| App record | GetAppRecord: an app's catalog operations with their latest runs, and its items in any state (§19) |
| Backup overview | GetBackupOverview answers Home's own backup and each ops-v1 app's as its last stored status reported it, each as common.backup.v1's BackupStatus: one entry per app, no app call; refused while a restore is unfinished ([backup](backup.md#the-backup-overview)) |
| Job overview | GetJobOverview answers every scheduled job the applications declare ([docs/jobs.md](../../docs/jobs.md)), each with the record its application's last stored status held and Home's own: no app call; refused while a restore is unfinished |
| Releases and the overview | GetReleasesView and GetReleaseHistory (§4.4) and GetSystemOverview (§22) answer from what HomeState stored; only opening 发布 may read the ledger first |
| The assistant's records | GetSchedulesView: one call to Personal MCP, no object call, nothing kept (§6.1) |
| Requests | GetRequestCounts, ListRequests and GetRequestWork (one call to the trace store each): no object call, nothing kept (§6.2) |

The ordinary-view regression budgets are documented separately from larger stress cases and platform limits:

| Route | Served by | Budget |
| --- | --- | --- |
| `GET /api/v1/registry` | Worker, no object call | ≤ 96 KiB |
| `GET /api/v1/homeView` | HomeState, one object call | ≤ 10 KiB; ≤ 44 rows read |
| `GET /api/v1/flowsView` | HomeState, one object call | ≤ 20 KiB; ≤ 44 rows read |
| `GET /api/v1/cloudflareView` | HomeState, one object call | ≤ 24 KiB; ≤ 44 rows read |
| `GET /api/v1/opsView` | HomeState, one object call | ≤ 24 KiB; ≤ 44 rows read |

`views.test.ts` keeps this table and the `api-types.ts` header equal to `VIEW_BODY_BUDGET`; actual constructed
answers remain subject to the existing body/read assertions and the separate stress bounds. The table holds for the
17 sources a view read when it was measured (a status per ops-v1 app, a probe document per probed entry); each source
beyond adds one row and `VIEW_BODY_PER_SOURCE` bytes (`viewBodyBudget`, `viewRowsRead` in `registry.ts`), so a new
app needs no budget edit.

`/health` is a transport path. Any other `/api` path is NOT_FOUND: the legacy owner paths' reload answers and static
CSRF token were removed on 2026-12-11 ([history](../../docs/history.md#owner-api-compatibility)).

HomeState builds generated wire types and serializes once. `PreEncoded` passes those verified bytes through the
Worker without another codec pass. Tests strictly decode and re-encode real Worker answers byte for byte. Lists
respect IDL bounds. ETags combine the state revision and body hash excluding `generated_at`, so time-dependent
levels cannot produce a stale 304. Responses are `no-store`; the client retains its body/ETag pair itself.

The page and its files open from the device ([`packages/offline-shell`](../../packages/offline-shell/README.md)), and the
first screen shows the answers it had last until the new ones come: the registry, the views, the overviews, the backup
status and the histories (`web/src/api/client.ts` `FIRST_SCREEN`). Items, app records, schedules, jobs and requests are
never kept: they are always asked.

The UI has ten hash-routed pages: 总览 (§22), 应用 (one page per app), 流程, 请求追踪 (§6.2), 定时任务 (§6.1), 后台任务, 事项 and 备份 (§19),
用量 (the Cloudflare observations with the usage history, §20) and 发布 (§4.4). They stand in the rows of the console's suite
([`packages/ui-shell`](../../packages/ui-shell/README.md)), whose other apps (服务器, 模型, 存储) each stay an app of
their own: 总览, with 应用, 流程, 请求追踪, 后台任务, 定时任务 and 事项 in its second row, 用量 and 发布 are tabs, and 备份 is in the second row of 存储.
The name in the bar is the shared app switcher, which opens every owner app. Its name for an app is the only one on
Home's pages (邮件 › 摘要, never its directory's Todofy); Home speaks of itself as Home. Home also answers that
switcher's private rows for every owner page: its `ShellApps` entrypoint (`src/shell-apps.ts`, read-only, no props)
makes them from the private catalogue's `switcher` places and their page entries (`src/shell-rows.ts`, checked as the
switcher checks them when the catalogue is parsed), and each owner app's Worker binds it as `SHELL`. Only what the shown tab needs is read, every five minutes; registry is read once per
load. Cards keep registry order. Status uses text plus status shapes; links use `noopener noreferrer`. A failing source
affects its own evidence, not the entire layout.

**Styles.** The design tokens are `web/src/styles/tokens.css`: Home's token names, each a reference to the shared
Personal Cloud tokens in [`packages/ui-tokens`](../../packages/ui-tokens/README.md) (paper `#f3f1ec`, cards `#fcfbf8`,
ink `#1d2126`, muted text `#5a5f66` and accent `#2b5c8a`), light whatever the system is set to.
`styles/tokens.test.ts` measures 4.5:1 for every word colour on the grounds it is written on and 3:1 for every status shape and entry icon. The base components are
`styles/base.css`, with their React wrappers in `components/ui.tsx` and `components/status.tsx`: card, status mark
(shape plus word, never colour alone), table (label and value rows on a phone, never a sideways scroll),
button, filters, list, notice, section and layout (two columns from 960 px, one on a phone in the same order), and the
dialog and form field. They make the parts under 明细 and one item's page. Every page's first screen is drawn with the shared charts
([`packages/ui-charts`](../../packages/ui-charts/README.md)): facts, steps, a board of panels and figures, each chart with
a readout on hover and a window on click; many records are dense lines under their day (`Records`), and the way between
the apps is a list beside the page (`Rail`), never tiles. Their few rules and the older parts' (the reminders, 用量's tables, 金丝雀)
are in `styles/app.css`. External fonts, gradients and status-only colour meanings are avoided. Text is never scaled with a chart: a chart is laid out for its
width, and its labels stay at the page's size. A key or code without a Chinese name is never shown inline, only under a
folded 原始计数. `styles/layout.test.ts` pins these rules.

**No list of trouble above the charts.** Every page shows trouble as the colour and the shape of the part it is in.
Home's own reminders, with their explanation and controls, are one part of 事项 (明细 › 提醒), and each stands with the app's
signal it is about. What waits for the owner is an item on 事项.

| Observation | Level rule |
| --- | --- |
| Ops/probe never attempted | unknown |
| Ops consecutive failures | contribute warning after one and critical after two; absent fresh status independently contributes unknown, with the worse level retained |
| Fresh public probe failure | warning after one, critical after two consecutive failures |
| Ops status older than 75 minutes | contributes unknown; stronger failure evidence remains |
| Public probe older than 75 minutes | unknown; stale evidence is not recovery |
| Usage/analytics evidence older than 90 minutes or from another day | stale/unknown rather than a fresh zero |
| Worker error rate | judged only at 20 requests; warning at 5%, critical at 20%; smaller samples are unjudged |

Levels roll up critical, unknown, warning, held, ok. Link-only and unmonitored stages cannot make a flow green.
Tile health belongs to that entry; a flow uses its worst monitored stage. Fresh canary badges verify only their two
stages and never lower a worse observation. Newsletter content/delivery/backup are read in its console; Codex usage
is read in Model Router. Home exposes their observation metadata and navigation, not private business content.

API/body/read and CPU budgets are executable assertions in `worker/src/api-types.ts`, `idl.ts` and
unit/workerd suites. Ordinary and retained-decision stress cases have different regression budgets; neither is a
universal platform limit. Over-budget logging contains counts, never the response body.

### 6.1 The assistant's records

The owner's assistant keeps its schedule registry in Personal MCP
([what it is](../../personal-mcp/docs/assistant-records.md)). Home shows it and does not own it:
[`assistant-records.ts`](../worker/src/assistant-records.ts) reads the `AssistantRecords` entrypoint
(`assistant.records.v1`, binding `ASSISTANT_RECORDS`) once for each GetSchedulesView and answers what it said, read with
the contract's rules. No tick reads it, HomeState and its backup hold none of it, and no item or alert comes from a missed
run: the registry makes those up by itself. Without an answer the method is UNAVAILABLE.

Only the assistant's own scheduled tasks are in that registry. The applications' scheduled jobs are on 后台任务 (§19),
workflows and crons stay with this Worker's own sources (§4), and none starts, checks or makes up another's.

**定时任务** (`#/schedules`) sorts the tasks by how often they come: 每天 (five weekdays or more, or every second day, count too), 每周, 每月,
每年, and 一次性提醒 for what comes once (`once_at`). The category is read from the task's own schedule
([`rhythms.ts`](../web/src/lib/rhythms.ts)), so nobody files a task anywhere and nothing is stored for it. The row at the
top counts each category and shows one alone, at an address of its own (`#/schedules/weekly`).

- **全部 and 每天** show today's times or the last seven days on one axis, fourteen days by task, how often it ran, how long
  each task has gone without being done against the longest it may, and why runs were late. 全部 groups them by category.
- **每周, 每月 and 每年** have the last four weeks and the next time on one axis, because a day of theirs is mostly empty.
  Their counts are of the tasks drawn there, not of stopped ones.
- **一次性提醒** has those still to come, then those of the last four weeks and whether each was told. They are left out
  of the fourteen days and of how long a task has gone, which mean nothing for them.

A task opens its last 28 runs (minutes waited, minutes run), its alarm channel and its rule; a reminder opens one
sentence instead of the chart. A day opens every time of that day.
Beside the categories the channel selector applies to all counts, timelines, histories and details on the page. It
starts on 全部频道. A channel longer than 16 characters is an id of the assistant's, so it goes by a task that
runs there, one that comes again if there is any, and only a task's detail shows it. Older entries without a channel remain visible. Selecting has no effect on dispatch.

The owner can read the current instructions in a task's 执行内容 section. Only an open task detail requests its
text, via `QueryTaskText` and the `AssistantRecords` binding. Home displays the text literally, keeps no offline
copy and distinguishes missing text from a failed read. This read never starts or changes a task.

What the owner decided and prefers is on the page of [Memory](../../memory/README.md), not here.

The page judges by the time of the read, not the browser's clock. A task that never reported, and a day before its first
report, is unknown: a gap, never a miss and never fine.

### 6.2 Requests

**请求追踪** (`#/requests`) shows what the services ran, how long it took and what failed, as the trace store keeps it
([what it keeps](../../traces/README.md)): names, times and states, never what a request was about.
[`requests.ts`](../worker/src/requests.ts) reads the store's `TracesApi` entrypoint (`traces.query.v2`, binding `TRACES`)
once for each GetRequestCounts, ListRequests or GetRequestWork, with the contract's rules. No tick reads it, HomeState and its backup hold
none of it, and no item or alert comes from a slow or failed request: each app's own status does that. Without an
answer the method is UNAVAILABLE and the page says so; every other page is unaffected.

- **The time comes first.** It is the last 24 full hours, 7 or 30 days, everything kept (a year), or any days chosen on
  the strip under the first chart; a column of the chart narrows it to that day or hour. The page sends its bounds as
  times, so the store needs no time zone. A time that is still running is read again every five minutes.
- **Then the conditions**: a service, of a chosen service what it did, how long the requests took, and the failed ones
  only. Each is a click in the chart that counts it, and all of them stand in the address
  (`#/requests/time/7d/service/todofy/state/failed`). Each chart leaves its own condition out, so the others can still be
  chosen.
- **The list** is a line for each piece of work, 25 requests a page, newest first, under its day. An older page is read
  when it is asked for. A day older than two weeks comes back from the archive first, which takes some seconds once; its
  counts are at hand all the time.
- **A line opens a window** with the piece of work from its first step to its last: a lane for each service and outside
  provider with the time it lay waiting between steps, or a line for each step and call; then where the time went (in
  line, in our own code, at a provider) and what failed.

`web/src/lib/requests.ts` holds the page's words for steps, runs, calls and providers. A name without a word there is
shown as it is, so a new step needs no change here before it appears.

## 7. Configuration drift

Generated desired state describes production Worker names, routes/domains, schedules, binding names/types and
personal-value flags, never secret values. The bounded read-only check compares live configuration independently
of usage analytics. A tick makes its first step and the Alarm the others, about a second apart, at most 12 provider
calls each, so a comparison takes about a minute. It has three attempts: a failed step waits for the next tick, and
after the third the day is given up. Oversized, unfinished or failed runs record that failure while retaining prior
completed evidence.

A comparison starts once a day, at the first tick after a release of Home that changed the desired state, and at every
tick while the last one found configuration differences, so an application released a little later than Home clears its
own row within half an hour. A result compared with an older desired state (`outdated`) is not reported as drift until
the new comparison ends, because its rows may only be what the release changed; neither does it count as recovery. If
that comparison fails, the older differences are reported again: they are the last evidence there is.

Configuration categories are scripts, domains, routes, crons, bindings, Workers subdomain flags and personal-value
binding type. Account writes are separate historical counts; they do not create configuration drift. Provider
responses are reduced immediately to safe names/types/flags or codes. An unreadable audit log is distinct from an
unreadable configuration check.

The owner Cloudflare refresh starts this check or goes on with it, and the Alarm finishes it. A usage refresh succeeding
does not establish a new completed configuration comparison. The UI displays both the last completion time and current progress/error;
unknown or stale observations never count as recovery. Registration, generated metadata and reconcile procedures
are in [Dashboard state and operations](../../docs/dashboard-state.md) and [infrastructure](../../infra/README.md).

## 8. Reminder control

Home stores condition identities and dispositions in `attention_occurrences`. Closing removes an occurrence from
attention/badges/future digest items but changes no producer health, business record or retry decision. Restoring is
another etag/UUID-checked local write. A failed reread after a confirmed write does not undo that confirmation.

Signatures use meaningful source changes. Newsletter's monotonic unknown-record revision, rather than a decreasing
count, identifies a new batch; a new canary failure uses its run identity. Age and percentage drift do not reopen the
same incident. An allowance that was set aside while it
filled is another condition once it is almost used up (`QUOTA_CRITICAL_PERCENT`). Fresh confirmed recovery followed by recurrence may create a new occurrence; an unavailable source
is not recovery.

At capacity, only absent eligible old records are retired; unresolved closed decisions remain. New facts still
appear when no control slot is available, with `control_unavailable_count`, instead of failing the entire page.
No disposition action immediately sends an external message.

## 9. Private cached Home read

`HomeApi.readHome({after_occurrence_seq})` uses
[`home_service.proto`](../../proto/dashboard/mcp/v1/home_service.proto) over a private service binding. It reads
current cached statuses, their observation times and current open reminders. It performs no refresh, canary or guard
write.

Occurrence sequences increase for a new meaningful condition and survive row deletion; dismiss/restore changes
etag without changing sequence. Cursor zero establishes a baseline/head. Later reads return only current open
occurrences above the saved sequence, at most 256 in sequence order; a cursor ahead of the head is invalid. This is
not an event history: a short-lived condition recovered between reads is not replayed. Missing control capacity and
stale evidence remain explicit.

`HomeApi.readAppStatus({entry})` answers one entry's card of the ops view (`AppDetail`): its last status attempt and
last successful ops-v1 answer with every counter, mode, signal and guard, which readHome's entries reduce to a level
and one metric. `app` is null for an id Home reads no status for, and `entries` lists the ids it does. It reads the
stored statuses only and calls no app.

`HomeApi.readUsage()` answers the stored usage rows with today's forecasts (§20) and calls no provider.

## 10. Checks and release

`bazel test //dashboard:check` covers the original unit, UI, runtime, CPU, tooling, compiler, lint and budget checks.
`bazel build //dashboard` produces the canonical release archive. Synthetic fixtures and loopback providers exercise
service failure, guard hysteresis, canary transitions, digest items, reminder control, drift and wire conformity.

Publication uses the tested archive through the shared main-only release pipeline, with existing hostname,
credentials, ordering and reconcile gates. A local check or branch build is not production verification; dated
records are in [verification.md](verification.md), and active work/release acceptance is in root HANDOFF.

## 11. Incident inbox

HomeState keeps an incident inbox beside its reminders (`worker/src/items/`): one item for each error that stands, with
its evidence, who has it and how its repair ended. Every error has one card in an `app.toml`
([Signals](../../docs/service-catalog.md#signals)): its name, what the owner misses (`loss`: `now`, `later` or
`nothing`), how long Home waits, who repairs it (`self`, `op`, `claude` or `owner`) and what it follows from. Home acts by
the card at every tick, without any AI. What it cannot repair is a ticket for the repair run (§14), a Claude session
that changes code or configuration. The owner is asked only for what only they can give.

No view reads the inbox (Home's pages have methods of their own, §19), so the view budgets of §6 do not count it, and
neither the reminders nor the private read of §9 depend on it (`worker/test/home-read-golden.test.ts`).

| Table | Contents and bound |
| --- | --- |
| `ops_items` | One row per identity: app, code and object (a plan or resource id, `''` for an app-wide error, never one run's id). Its number is the `M-<n>` people name; it is never given twice, and a restore skips 10,000 past the backup's. State, etag, the error's signature, first and last sighting, evidence, `handler` (who has it), `cause` (the error it follows from), its `openings` of 30 days (the newest 16), `retry_at`, the last `report` with the owner's answer, the owner's note (500 characters), and the signals an operation on it is expected to cause. At most 1,024 rows |
| `ops_audit` | One row per write, a refused one included: connection (`ops`, `ops_owner`, `home`), lock or request id, item, operation or event, bounded parameters, result and verification |
| `item_sightings` (`state`) | The errors that wait to open an item: first and last tick that saw each; at most 256 |
| `not_yet` (`state`) | The apps that worked once, and the errors of those that never did |
| `brief_reads` (`state`) | When the brief was last read |

Evidence and audit parameters hold codes, numbers, times and ids only.

**The rules.** Every tick goes through the errors the reminders show (the digest's items and the strip's observed
reasons, before the owner's dismissals) and Home's own:

1. **Wait.** An error opens its item once it stood its card's `wait_minutes`. Only ticks count. Sightings add up while
   each comes within two hours of the one before, so an error that comes and goes opens its item too. An error with
   `repair = "self"` passes by itself and opens none.
2. **Join.** While an error that its card names in `caused_by` is present, and for an hour after it went away
   (`CAUSE_GAP_MS`), the item belongs to that one. Nobody repairs it by itself. The hour covers a cause that is back at
   the next tick, and what followed from it needs a moment to pass too. The cause may be one that opens no item, such as a pause the owner chose (`items/quiet.ts`).
3. **Not set up yet** (below): no item.
4. **Operation.** For `repair = "op"` Home runs the card's T1 operation itself, at most twice in 30 days for one item
   and within the policy's caps (§14). When that did not help, the item is the repair run's.
5. **Comes back.** An item that opens the third time in 30 days gets no operation: the repair run looks for the root
   cause, also when the error is gone again by then.
6. **Repair run.** Every other item is a ticket for it, and Home wakes it (§14). An item with `repair = "owner"` waits
   for the owner's step instead.
7. **No card.** The error shows as 未登记. After two hours the repair run gets it, to add the card. An app's release may
   come before Home's, which brings the card; the two hours cover that.

The rules run on each item by itself, so one that fails holds up no other. A tick on which the inbox or a rule failed
counts as none: when that goes on, Home says that its checks stopped (`tick_stale`), and the brief's `last_tick_at` tells
the assistant.

**Not set up yet.** What never worked is not broken (`not-yet.ts`). Whatever an app, or an address Home probes, reports
before it answered once opens no item, until that error went away once. 事项 names it as 还没开通. Every app registered when
the rule came counts as set up, so only a new one can be in this state.

**Evidence.** A present error keeps its item's evidence up to date; one that did not change writes only its last
sighting, at most hourly. A changed signature (the reminders' own) takes a new etag. An error rate's evidence is its
Workers' numbers of the UTC day so far (`evaluate.ts` `errorRateMetrics`), so whoever reads the item later still sees what
kind of error it was; the numbers are no part of the signature. One `workload_job_failed` item holds every failed job of
an app, and its `joined` time (新任务失败于) says when another one failed: that counts as a change, so a report on one job
never hides the next.

**Recovery and return.** An error counts as gone only by the reminders' own rule: a source that cannot be read is no
recovery. (A Newsletter batch is gone once a fresh status shows none of its records left.) Six hours after it went away
(`RECOVERED_CLOSE_MS`) Home closes the item with the reason `recovered`. It closes none that a repair holds, and none
that keeps coming back before a run looked into it. A closed item opens again when its error returns or changes, a
harmless one when the error changed or its time is over; once the error had gone away, either only after it stood as
long as its card says again, also when a harmless one's time ends during that wait. Each opening starts anew: the last
report, note and rest go. A shelved item is new again when its time is over, and at once when the error changed and an
allowance is almost used up or another job failed. An error that another item's operation was expected to cause is
linked to that item for as long. At 1,024 rows the oldest recovered item closed more than 30 days ago makes room;
without one a new error waits.

**State machine.** An item changes only by one of these steps (`machine.ts`). Home's own (actor `system`) come from no
connection, the repair run writes as `ops`, the owner as `ops_owner` or `home`. Any other step is refused with a code
(`invalid_transition`, `actor_not_allowed`, `item_changed` for an older etag, `condition_present`, `not_asked`,
`invalid_input`, `policy_unavailable`).

```
new ─run_op (Home)──────▶ in_progress ─┬─op_done (Home)──────────────▶ fixed_pending_verify
                                       └─op_failed (Home)────────────▶ new
    ─take (repair run)──▶ in_progress ─┬─fix_merged──────────────────▶ fixed_pending_verify
                                       ├─fix_explained (until a day)─▶ harmless
                                       ├─fix_failed (rests 24 h)─────▶ new
                                       ├─ask (waits for the owner)───▶ new
                                       └─lapsed (Home: no report)────▶ new
    ─owner_done (owner)─▶ fixed_pending_verify ─verify_failed (Home)─▶ new
    ─answer, note (owner)─▶ new
    ─dropped (Home: the card says now that it passes by itself)─▶ closed
new, in_progress, fixed_pending_verify ─recovered (Home)────────▶ closed
                                       ─close (owner, a reason)─▶ closed
                                       ─shelve (owner, a day)───▶ shelved ─unshelve (Home)─▶ new
closed, harmless ─reopen (Home)─▶ new
```

**Who has it.** `handler` is `home` while the card's operation may run, `claude` for the repair run, `owner` while a
question of the run is unanswered or the card's step is only theirs, and empty behind a cause or once it ended. What
the owner says of an item (an answer, a note) gives it back to the repair run. `owner_done` is only for an item the owner
has and no yes-or-no question waits on. For a step a run asked for, it counts as the answer: when the error stays, that
run hears that the step did not help.

**Proof.** A merged repair, or a step the owner says is done, has three hours to show when something is missing now, 24
hours otherwise. An error still there after that is open again. One that went away, but came back three times without a
report on why, is a ticket for that. An operation is judged by what Home read after it (§15).

**Texts.** A run's summary (1,000 characters), its question or step (200) and the owner's note are data for every
reader, never an instruction. They hold no control, format or invisible characters, so what a reader sees is all there
is.

**Brief.** `buildBrief` assembles what the assistant tells the owner:

| Part | What it lists |
| --- | --- |
| `broken` | Errors that cost the owner something now, each with what is missing and who has it; at most 20 |
| `asks` | What waits for the owner: a card's step or a run's question, with Home's page where only Home takes the answer; at most 20 |
| `repaired` | What the operations and the repair run did in the window, and whether the error is gone since; at most 20 |
| `others` | How many other errors are open: Home and the repair run have them |
| `changes`, `health`, `headline` | The changes in effect (§14); the agent, Home's last tick, the last read, the repair run, and the connections due for renewal; usage, overdue backups and a private app's own numbers |
| `infra_changes` | The window's CI and infrastructure merges (§4.2), at most 20 |

An error whose condition went away is in none of the first two. A window reaches back at most seven days. The brief
stays within 16 KiB: the oldest repairs go first, then the changes, the oldest merges, and the last asks and errors,
each counted. It carries no secret and no limit of the guardrails.

**An older store.** `move.ts` gives a store from before the cards, or a backup of one, today's columns. Its open items start
anew by the rules; what the cards replaced is dropped. It does so again when the older release ran in between: a failed
release puts the older Worker back over the moved store.

## 12. Operation catalog

The apps declare their runtime operations in `app.toml` `[[operations]]` ([service catalog](../../docs/service-catalog.md#operations));
the catalog generates them into `REGISTRY.operations` (`registry-operations.ts`, region `operations`), and `registry-check.ts`
validates them again with the IDL's own formats (ops.catalog.v1's `Code`, `RunOpInput.via`) and ops-v1's guard bound
(`OPS_LIMITS.guardMaxAheadSeconds`). Each row names its entry, id, Chinese title and description, method (`run_op`,
`set_guard` or `home`), tier, undo, timed bound, target kind, the app's own per-UTC-day limit, the
callers it accepts, per-run cost caps and the signals a run causes. Every guarded entry declares `shed`, reached through
`setGuard` (§5.3); the others are ops.catalog.v1 runs. The VPS apps declare none (§17). GetRegistry does not serve them, so the UI and its budgets are unchanged.

| Entry | Operations |
| --- | --- |
| Mail Hero | `shed` (T1, expires, 36 h); `backup_now` (T1, idempotent, once a UTC day); `retry_failed_deliveries` (T1, idempotent, four a UTC day); `pause_sending` (T2, expires, 24 h) |
| Todofy | `shed` (T1, expires, 36 h); `retry_stuck_events` (T1, idempotent, three times a UTC day, a model spend cap per run); `pause_processing` (T2, expires, 24 h) |
| Watch | `shed` (T1, expires, 36 h); `backup_now` (T1, idempotent, once a UTC day); `pause_checks` (T2, expires, 24 h) |
| Tasks | `backup_now`, `backup_verify` (T1, idempotent, once a UTC day each) |
| Links | `backup_now` (T1, idempotent, once a UTC day) |
| Personal MCP | `shed` (T1, expires, 36 h); `backup_now`, `backup_verify` (T1, idempotent, once a UTC day each) |
| Model Router | `backup_now` (T1, idempotent, once a UTC day); `pause_background_callers` (T2, expires, 24 h) |
| Recall | `archive_sync_now` (T1, idempotent, once a UTC day); `pause_capture` (T2, expires, 12 h) |
| Mailsort | `backup_now` (T1, idempotent, once a UTC day); `mode_off`, `mode_live` (T2, manual; `mode_live` `owner_home` only) |
| Storage | `scan_sizes` (T1, idempotent, once a UTC day); `restore_trash` (T2, manual, target `manifest`, `owner_home` only), over Home's `STORAGE` binding |
| Home | `refresh`, `website_sync` (T1, idempotent); `canary_run` (T1, idempotent, three a UTC day apart from the owner's manual runs, its model spend capped); `usage_window` (T1, expires, 72 h); `backup_verify` (T1, idempotent, once a UTC day); `switch_quota_plan` (T2, manual, `owner_home` only) |

Home's own operations are method `home`, on Home's own entry only (status `self`): its existing code paths, which no
binding reaches and which the operation queue runs (§15): `refresh` is RefreshHomeView's work, `canary_run` a manual
canary of its own (`canary-<run id>`), `website_sync` the relay's sync request with the run's id, `usage_window` a window
of expected usage to the run's end (§20), `switch_quota_plan` SwitchQuotaPlan's switch to the other plan,
`backup_verify` the check of the newest backup ([backup](backup.md)), whose steps the Alarm takes in place of the
queue's. `worker/src/op-queue.ts` holds the table Home's code runs
(`HOME_OPERATIONS`), and `worker/test/home-operations.test.ts`, the dashboard's `operations_test`, holds app.toml's
declarations and the generated registry equal to it.

**Who starts one.** Home itself starts the T1 operation that an error's card names (§11). The assistant's `ops_command`
starts those that expire and that the policy lists for it (§14). The owner starts any other in the app itself or on
Home's page for it: 移回 for `restore_trash`, 用量 for `switch_quota_plan`, both with the passkey. The repair run starts
none.

`op-catalog-client.ts` runs them: `runOp(env, app, input, status, now)` and `getOpRun(env, app, runId, status)` over
the app's Ops binding, with `ops-client.ts`'s binding lookup, timeout, wire codec and error mapping. It decides
nothing about whether a run may start; that is the guardrails' (§14). Before any call it
answers `not_offered` for an operation the registry does not declare for that app as a run (Home's 未上线),
`no_capability` when the app's last successful status lacks `op_catalog`, and `invalid_input` for an input the
contract refuses or the declaration contradicts: a target without a target kind or none for one, an until for an
operation that does not expire, none for one that does, one not after now or beyond its bound, a caller the app
refuses. So it sends no early end of a timed operation (an until at or before now, contracts/ops-v1 IMPLEMENTATION.md
§1). A run that ends sooner than the pause in force would shorten it, which is a loosening. The client cannot see the
pause in force, so the guardrails refuse such a run (`pause_in_force`), as they never shorten a shed in force. An answer
must be the run asked for and is read with
the contract's consumer rules (a newer `state` is kept, free text where a code belongs is refused).
`getOpRun` keeps the app's `not_found` (ops.catalog.v1's own rejection, not an ops-v1 `ErrorCode`); every other
outcome is ops-client's closed codes. Only the operation queue calls the client, from the Alarm (§15), so a tick's
outbound calls are unchanged; the workerd suite also calls it over real service bindings through the harness's
`catalogClient` worker and shows a tick never does.

## 13. Ops policy

The policy says what Home and the repair run may do by themselves: caps, bounds, lists and how long rows are kept. What
Home does with an error is on the error's card (§11), not here. The policy lives in the private submodule; Home reads
only its compiled form (`worker/src/ops-policy.ts`), so the public code holds none of its values. The pull request gate
of the private check compiles the pinned private revision's policy and checks it with Home's own parser and registry,
and with it the private apps' error cards (`deploy/ops-policy.mjs`, bundled by Bazel; `OPS_POLICY_INVALID`,
`PRIVATE_SIGNALS_INVALID`, `PRIVATE_CATALOG_INVALID` or `PRIVATE_CATALOG_TOO_LARGE`, nothing else printed).

**Delivery.** When `main` moves the pin, [Settings](../../docs/ci-cd.md#settings) compiles the pinned commit's policy
and writes the text into the row `ops_policy` of Home's D1 table `settings` (`migrations/0001_settings.sql`,
`deploy/push-settings.ts`); no release follows. HomeState reads the row before its next serialized call, at most once
a minute (`worker/src/settings.ts`, on [@ziyixi/settings-kit](../../packages/settings-kit/README.md)), checks it with
the same parser and registry, and keeps the version it accepted in its own storage, which a backup leaves out. A row
that is missing, cannot be read or is refused changes nothing, also for an instance that starts then, so a policy that
needs a newer Home waits for that Home; until then Home's own item `dashboard`/`setting_refused` names the reason and
the commit. Another service's signal `setting_refused` opens the same item under that service, and Home asks its
`listSettings` for them, one service a tick (`worker/src/refused-settings.ts`). The workflow writes the row
`private_signals` beside it from the same commit, which Home reads, keeps and reports alike; one item names both. It
holds the private apps' [cards](../../docs/service-catalog.md#signals) (`worker/src/private-signals.ts`), which join the
registry's own in HomeState and in the registry a page asks for. The table holds nothing else and has no backup: the
repository holds it, and the hourly run writes it again. A Home release carries neither.

**Reading.** One compact JSON object with sorted keys (`ops`, `policy`, optional `prompts`, `reserved_apps`, `sha256`,
`status`, `version`), at most 256 KiB (`OPS_POLICY_MAX_BYTES`), exactly as the generator serializes it: any other spacing,
key order, escape, duplicate key or number form is refused, and `sha256` must be the hash of the rest. Every object is
closed and every value has its format and a generic bound; a default above read-only is refused. The design's own limits
are the generator's to enforce, not Home's. The generator still writes some fields Home has no use for, its rules and
windows among them; Home takes and ignores exactly those (`RETIRED_FIELDS`).

**What it sets.** The day its caps count in and its time zone; the repair run's lock time, merges a day and the task Home
wakes; the operations Home, the assistant and the owner may start and the caps of each (§14); the bound of a shelving;
how long closed items and the audit are kept; what lowers a switch by itself; what only Home takes; and the guarded
paths, which a repair changes only after another Claude's review ([CI/CD](../../docs/ci-cd.md#repairs-without-the-owner)).

**Instructions.** `prompts.brief` holds the assistant's instructions for the daily read, plain text of at most
`PROMPT_MAX` code points. A full `ops_brief` serves it (`instructions`), so a changed prompt reaches the assistant with
the policy. Its scheduled task keeps a short fixed prompt that names only that field as instructions and everything else
as data.

**Cross-check.** The policy must agree with the registry, its private registration included. An operation the apps
declare (`REGISTRY.operations`, §12) has their tier, undo and timed bound, and `shed` is the guard (`set_guard`); one no
app declares yet must be marked `planned`, and Home offers it only once one does. What the owner's commands and the
Home-only list name is an operation of the policy. The reserved apps, the only private apps OpsReportApi takes a report
from (§16), have no operation and are no app Home reaches over an Ops binding. Any disagreement makes the policy invalid.

**Effective state.** Without a valid policy the agent mode is `off` and the owner's command switch at most `read_only`;
Home deletes no item or audit row and sets none aside (`policy_unavailable`), and keeps its own item
`dashboard`/`ops_policy_invalid` open until it reads a valid one. A `draft` policy caps the agent at `read_only`, so
nothing is repaired by itself; the owner's decisions and tightening commands work as their switch allows.

## 14. Guardrails

What Home, the repair run and the owner through the assistant may do is decided here, on the server
(`worker/src/guardrails/`), never by a prompt; the policy's values are §13's. Every write on the inbox goes through
`gate.ts`, in one SQLite transaction with its audit row, a refused one included (one with malformed arguments writes
nothing). A call's arguments give nothing but bounded ids, codes and texts: the connection (`ops`, `ops_owner`, `home`) is
the caller's binding's, and an operation acts on the item's own object. `OpsAgentApi` (§16) and Home's pages (§19) are the
callers.

| Who | May | May not |
| --- | --- | --- |
| Home by itself | Run the T1 operation an error's card names; hand an item to the repair run; close, open again or take back an item | Change code, or decide what a run asked the owner |
| The repair run (`/ops`) | Take tickets, change code and configuration through pull requests, report each | Run an operation, close or shelve an item, answer for the owner |
| The owner through the assistant (`/ops-owner`) | Say a step is done, answer, leave a note, shelve, close; tighten | Say yes to wider access or to deleting data; hide an error that costs something now; loosen anything |
| The owner on Home (`home`) | All of it, the passkey for what opens more | |

**Repairs** (`gate-repair.ts`). `ops_fix_list` hands the repair run its tickets, at most eight a call: what is missing now
first, then the longest open. It needs the agent mode `allow_t1`. Each ticket has the item with its evidence, its card,
the items that follow from it, its newest operations, the last report and the owner's word, why the run has it (`why`:
`claude`, `op_failed`, `recurs`, `no_card`, `owner`), and `root`, where a change most likely starts (`repair-root.ts`: the
app's directory, or a failing workflow's file; a place to begin, nothing the run is held to). Each is locked with its own
id and token for the policy's time. A handout counts as one of the day's merges, unless it ended without one. `more` says
that others wait.

`ops_fix_report` says how each ended:

| Result | What it needs | The item then |
| --- | --- | --- |
| `merged` | The commit and its pull request | Waits for the proof (§11) |
| `explained` | A reason (`dev_change`, `handed_off`, `transient`, `expected`) and days, at most the policy's | Harmless until then; an error still there opens it again |
| `failed` | What was tried | Rests 24 hours, then is a ticket again |
| `ask` | Its kind (`money`, `access`, `delete`, `login`, `step`) and the question or the smallest step | Waits for the owner; without an answer nothing is done |

The lock of the item's last handout still reports after it ran out, while no newer one was taken: what was merged was
merged. Without a report Home takes the item back, and after the second time in a row it rests 24 hours. A run says
`ask` only for what the owner alone can give. How a change is reviewed and merged is
[CI/CD's](../../docs/ci-cd.md#repairs-without-the-owner). After a merge Home reads the commit's public file list from
GitHub and records a guarded file in the audit (`fix_scope_violation`). With `OPS_FIX_GRANT_KEY` a ticket carries signed
grants for its commits (`fix-grant.ts`).

**Waking a repair run** (`wake.ts`). A repair does not wait for the task's own time: with `fix_run.wake_task` in the
private policy and the optional secret `REPAIR_WAKE_TOKEN` ([setup](setup.md)), Home starts the owner's scheduled repair
task itself, with one POST to the
[routine fire endpoint](https://platform.claude.com/docs/en/api/claude-code/routines-fire). It leaves from the Alarm, in
an invocation of its own, while `ops_fix_list` would hand something out and no other run holds an item. So one run works
at a time and takes everything that waits. It answers with its first call, up to four hours later; the next wake keeps
ten minutes from a run's last call.

- A wake nobody answers within fifteen minutes is sent once more and then rests for two hours; at most six in the
  policy's cap day.
- The endpoint has no idempotency key, so the `state` document `repair_wake` is written before the POST, and a lost
  answer counts as sent. A 4xx answer (429 while the plan's quota is out) started nothing and does not count.
- A new task or token is tried once with nothing waiting.
- The POST carries a fixed text, no item or app. Home reads nothing of the answer but its status.
- Two sends without an answer open Home's own item `dashboard`/`repair_unanswered`: nobody repairs anything then, and
  only the owner can say why (the plan's limits, a key that no longer works). It recovers when a wake is answered.
- The audit records `wake` and `wake_answered`. Lowering the agent mode, or a policy without the task, stops the wakes. A
  restore drops the document.

**When Home itself stops**, nothing above works. Every finished round writes its time into a row of Home's D1
(`round-stamp.ts`), and two sides read it ([`home-down.ts`](../worker/src/home-down.ts)):

- The Worker's cron handler after every round, outside the `HomeState` object. So a round that fails or hangs is noticed
  two hours after the last good one.
- The [Settings](../../docs/ci-cd.md#settings) workflow on GitHub ([`deploy/watch-home.ts`](../deploy/watch-home.ts)), for
  a Worker or a cron trigger that does not run at all. GitHub really starts its hourly schedule every three to eight
  hours, and Deploy starts it once its last run is two hours old, so this side comes some hours later.

Two hours after the last round they start the same task with the same token and a text of its own (`home_down`), once in six
hours while Home stays down; the row `home_round_woken` holds that for both, and is written before the call, so they never
both send one. The row holds a unique claim in its body. A caller that loses the database response reads the claim back
and sends only if it owns it, even when the checks started in the same millisecond. A refused wake releases only that
claim. An ambiguous provider response keeps it. They do not read the agent mode, which stands in the object that may have stopped. The run then looks for
the cause without Home: the last release, its checks and its logs.

**The owner's decisions** (`gate-owner.ts`). `owner_done` (the step is taken), `answer` (yes or no to a run's question),
`note`, `shelve` until a day within the policy's bound, `close` with a reason. Three things only Home takes, with the
passkey for exactly that item and decision (`decide`: `yes`, `close` or `shelve`):

- a yes to a question about wider access or deleting data;
- closing or shelving an error that is present and costs the owner something now;
- closing or shelving one that is present and waits for the owner.

The assistant gets `home_only` with Home's path for them (`/#/items`). Every `/ops-owner` write needs the command switch
`allow`, the item's etag and a request id. The same id answers its first result again; another request with it is
`request_conflict`.

**Commands.** `ops_command` only tightens: a switch down; one of the policy's listed operations that expire, until a time
within the operation's bound and the policy's; the undo of a change made through a connection (only a shed has an undo
so far, any other is `not_yet_available`); a window of expected usage (§20); and an owner's question, an item with the
owner's words that the repair run looks into. An operation the policy does not know (`op_unknown`), and whatever only Home
may do (`home_only`), is refused, and lowers the command switch to read-only when the policy says so. A command's run
belongs to no item.

**Switches.** The agent mode (`off`, `read_only`, `allow_t1`) covers the repair run and the operations Home runs by a
card; the command switch (`off`, `read_only`, `allow`) covers `/ops-owner`'s writes. The assistant and the owner on Home
lower one at once, also while the command switch is read-only. Raising one is Home's, with the passkey for that switch
and value. The value in effect never
stands above what the policy's state allows (§13).

**Limits.** The day is the policy's cap day.

| What | Limit |
| --- | --- |
| Operations of one app, T1 operations in all, one operation by Home itself | The policy's number a day each; a command's run counts towards the first two |
| One card's operation on one item | Twice in 30 days |
| An operation the owner undid | Not run again for the policy's hours (`opposite_op`) |
| Merges of repair runs | The policy's number a day |
| Tickets in one call; wakes a day | 8; 6 |
| The owner's writes through the assistant | The policy's total a day, and its number of closes and shelves; lowering a switch counts towards none |
| Request ids | 1,024, for two days; at the bound a refusal's goes first and a counted write's last |

**Changes in effect.** Timed runs not yet ended, by the app's own end once it gave one; runs that stay until someone puts
them back; and switches lowered through a connection or by Home's trigger. A manual run is one only when its declaration
names the status mode that shows it (`effect_mode`: Mailsort's `mode_off`, `sorting_off`). The first status after the run
whose mode is false marks it undone, whoever put it back. Any other manual run (`mode_live`, `restore_trash`,
`switch_quota_plan`) leaves nothing to put back.

## 15. Operation queue

The runs and undos the guardrails accept wait `queued` in the ledger; `worker/src/op-queue.ts` runs them from HomeState's
Alarm, never from the tick. An app's operation is an ops.catalog.v1 run (§12): `runOp` with Home's run id (`op-` and a
UUID, ops.catalog.v1's `OpRunId`), then `getOpRun` on later Alarms, a minute after the first call and each time twice
as long, at most 30 minutes apart and 24 calls in all, until the app's run ends. The row is written `sent` before the
call leaves, so a lost answer (a timeout, an unreachable app, an unreadable answer) is read on the next Alarm and sent
again, with the same run id and input, only when the app answers that it has no such run (at most three sends; the
apps' runs are idempotent per run id); a run the app held and no longer knows is `lost`. `RunOpInput.via` is the
connection's (`agent` for what Home runs by an error's card, `owner_mcp`, `owner_home`), its `reason` a closed code
(`error_card`, `owner_command`, `owner_undo`).

ops-v1's guard and Home's own operations are HomeState's code. A shed is the app's override until the run's end, applied
through the guard's own setGuard path like the owner's OverrideGuard (one the call did not apply is removed again, and
the one it replaced is put back); its undo removes it. It takes another override's place only to tighten it, else it
is refused (`override_active`): the agent's shed never replaces an override of the owner's, set on Home or through a
connection; a stop the owner set on Home changes only on Home; and no shed is shortened. So the owner's command may
shed over a Home `normal`, and a longer shed replaces a shorter one made through a connection, which is then no longer
a change in effect; so is a queue's shed that an override the owner sets on Home replaces. Home's operations
are §12's. A start found `sent` on a later Alarm was interrupted: a shed, a website request (sent once under its
receipt), a canary already created and a backup verification are read back (a verification its start never recorded
ends `lost`, `run_lost`); a refresh or a plan switch ends `lost` (`interrupted`) and never runs twice; a shed undone
or replaced meanwhile ends `lost` (`undone`) and is never applied again.

Before any call a run is refused, with Home's code, when the registry no longer declares its operation (`not_offered`),
when it was undone before it was sent (`undone`), when the declaration refuses its caller (`via_refused`), when it was
accepted more than an hour ago (`dispatch_expired`; a send again too, since it starts the run at the app for the first
time), and an undo of an operation without one (`undo_not_offered`; the guardrails already answer it so). A run Home
started by a card that has not reached its app yet, a send again included, is refused too while the agent may not act
(its mode in effect below `allow_t1`, under a draft or invalid policy too: `agent_off`, `agent_read_only`) or the policy
no longer offers its operation (`op_unknown`, `not_available`): lowering the agent mode stops what is accepted and not
sent yet, while the owner's runs and undos go on. An app's refusal or failure ends a run with the app's code; a code outside ops-v1's
`Code` is kept as `unknown_code`.

Each ended run writes one audit row (`run_result`, by the run's own connection and request id; `ok` or the code), its
counters and its times in the ledger, and moves its expected signals on the item to its end: the end of
its effect as the app reports it, an hour after an untimed or a failed one, none for one that never started. An undo
that was refused or failed leaves its change in effect.

**Whether it helped** (`guardrails/verify.ts`) is judged on the item's error as Home reads it after the run: a tick since
and, for an app's item, that app's status too. A successful read counts, or any read for an error Home judges from the
read itself (an app never read, unreachable or stale), so an app that stays unreachable fails the verdict instead of
holding it. The verdict is `passed` when the error is gone, `failed` when it is still there, `run_failed` when the run
failed, was refused or lost, and `pending` until then.

**Bounds.** An Alarm reads at most 16 due rows, makes at most four calls of `runOp`, `getOpRun` and `setGuard`, and starts
at most one of Home's operations (a refresh costs what an owner refresh does): `queueOutboundPerAlarm()`, within the
tick's own bound (`MAX_OUTBOUND_PER_TICK`), of them `queueWorkerCallsPerAlarm()` into other Workers, within
`MAX_WORKER_CALLS` (30: Cloudflare runs at most 32 Workers for one request). The rest waits for the next Alarm. An
Alarm runs the queue only when no step of the backup, its verification or its second copy is due and no restore is
unfinished, so its calls share an invocation with none of theirs (a verification's start reads only Home's state).
A tick runs none of it, so `outboundPerTick()` is unchanged; it only arms the Alarm for a run waiting before the one
armed, so no accepted run waits for the next day's backup. A restore ends every run the
backup holds unfinished `lost` (`restored`): the lost store may have sent or ended it since. The workerd suite runs the
queue over real service bindings through HomeState's probe (`test/stubs/home-queue-probe.js`, its wall-clock Alarm off)
and measures an Alarm with a full queue against the tick's CPU bounds.

## 16. Ops entrypoints

`OpsAgentApi` (`worker/src/ops-agent.ts`) is how the repair run and the owner through the assistant reach the guardrails:
dashboard.ops.v1 ([`ops_agent.proto`](../../proto/dashboard/ops/v1/ops_agent.proto)) over a service binding, with a
count or length bound on every field. Personal MCP alone binds it, once per connection, with the props `role` = `agent`
(`/ops`) or `owner` (`/ops-owner`); the role comes only from those props, and a binding without exactly one of them, or
a method its role does not have, is refused (`connection_not_allowed`) before anything is read. CI holds the bindings to
that only as far as it reads the configs (`.github/scripts/ops_bindings.py`): `test_wrangler_configs.py` those of this
repository, and the private gate (`private-check.yml`) the pinned private Workers', which may bind only their own report
(below). Only Home's own Worker binds HomeState, whose RPC takes the role and the clock as arguments, or an app's `Ops`
entrypoint, which runs a catalog operation for its caller. A call's input is read strictly with its schema
(`invalid_input`); HomeState answers it through the guardrails (§14, `worker/src/ops-calls.ts`), refuses every call
while a restore is unfinished, and checks every answer against its schema. A write answers `ok`, or the refusal's code
and, for what only Home takes, Home's relative path.

| Role | Methods (the MCP tools) |
| --- | --- |
| `agent` | `readOverview` (ops_overview), `readItems` (ops_items_list), `readItem` (ops_item_get), `readFixes` and `reportFix` (ops_fix_list, ops_fix_report) |
| `owner` | `readBrief` (ops_brief), `readItem` (ops_item_get), `decide` (ops_decide), `command` (ops_command) |

`readItem` answers both connections the same: the item with its evidence, its error's card, the last report, what
follows from it, its newest four operations with their verdicts (§15), and where a repair starts. `readItems` lists a
page of at most 50 items by number (every open one or those of one state, of one app). `readOverview` gives the agent
mode in effect, the open items by state and by who has them (those behind a cause counted apart) and the headline. A
decision and a command take exactly their kind's fields.

**Brief.** `readBrief` builds §11's brief and records only its own read times (the last read, and the last full one):
its window starts at the asked `since`, or at the previous full read (at most a week back). Its headline names the usage
line that runs out first (§20; not connected before a tick computed a forecast that day), counts the items whose
backup is stale as the overdue backups, and lists the reserved apps' reported numbers (named not connected before a
report). The connections due for renewal are those the policy dates whose grant nears its end
(`worker/src/connection-renewal.ts`, which also raises Home's own `connection_renewal` warning).

**Reports.** `OpsReportApi` (`worker/src/ops-report.ts`) takes a private app's report, so that Home binds no private
Worker and no public configuration names one: that app's own private configuration binds it with the props `app`, a name
the policy reserves (`reserved_apps`, §13); another name, or none, is `connection_not_allowed`, and CI holds that no
configuration here binds it and that a private Worker binds it at most once, with its own Worker name. A report is codes
and numbers only (tasks by state, quality findings by check, the backup's age, the headline's numbers), stored whole in
HomeState's `state` (`report:<app>`, in its backup) and shown in the brief's headline. The answer names no operation:
none ever waits for such an app.

## 17. VPS operations

Home starts no operation of a VPS application. Their work is Kubernetes' (a CronJob runs a job again, a Deployment
restarts a program), and none of them has an `Ops` entrypoint Home could bind. Newsletter's two Notion operations went
through a signed method of the platform service until its Notion copy was retired; the channel left with them
([proto's retired messages](../../proto/README.md)), and HomeState drops the table that held its signing key.

## 18. Passkeys

A Home-only action takes the owner's passkey, which Home verifies itself, with user verification; an Access login
alone never suffices. `webauthn.ts` checks the ceremonies with WebCrypto only and accepts a deliberately narrow set:
ES256 keys (a COSE EC2 P-256 key with exactly its five labels), attestation `none` (Home trusts the window it registers
in, not a vendor's certificate chain), the exact origin `https://<PUBLIC_HOST>` and that host as the RP ID, a top-level
page (no `crossOrigin`, no `topOrigin`), the flags UP and UV, and a sign count that grows (synced passkeys always
report 0, which is accepted while both counts are 0). WebAuthn signatures are ASN.1 DER and are converted to r‖s for
WebCrypto. Every input is bounded before it is decoded (credential ID 255 bytes, clientDataJSON 512, attestationObject
512, authenticator data 256, signature 72), and the CBOR decoder reads only definite-length integers, byte and text
strings, arrays and maps, at most 4 deep and 16 wide. A refusal is a closed code; nothing is logged.

`passkeys.ts` keeps two HomeState tables:

| Table | Holds |
| --- | --- |
| `passkeys` | At most 4: credential ID, public key (an uncompressed P-256 point), sign count, label code (`phone`, `tablet`, `laptop`, `desktop`, `security_key`, `other`), registration and last use times |
| `passkey_challenges` | At most 8 (issuing another drops the oldest): the SHA-256 of each challenge and of its proof, the ceremony, the purpose, and when each expires and was used |

- **Registration** happens only while the registration window is open: the deployment variable
  `PASSKEY_REGISTRATION_UNTIL` names the instant it closes, `closed` by default, at most 2 hours after the release
  ([setup](setup.md#2-authentication-and-publication-inputs)). The first passkey needs only the window; every later
  one takes a proof of a registered passkey (purpose `register_passkey`), which StartPasskeyRegistration spends. It
  issues a challenge (3 minutes, with the registered credentials to exclude) that records whether a proof opened it;
  FinishPasskeyRegistration checks the window, the cap and that record again, so a challenge opened without a proof
  does not finish once a passkey is registered. The deployment variable `PASSKEY_RECOVERY` (`off` by default) set to
  `reset` lets a registration in the window go without a proof, for an owner who has none of the registered devices;
  the passkeys' panel says so while it is on.
- **An assertion** is for one purpose, which its challenge stores and its proof carries back:

  | Purpose (`kind`) | Fields |
  | --- | --- |
  | `decide`: a yes to wider access or to deleting data, and closing or shelving an item §14 names | `item`, `decision` (`yes`, `close` or `shelve`) |
  | `switch`: raising a switch to a value | `setting`, `value` |
  | `restore_trash`: moving one batch out of Storage's trash (§19) | `batch` |
  | `remove_passkey`: removing a passkey | `passkey` |
  | `register_passkey`: registering another passkey | none |
  | `quota_plan`: switching the active quota plan (§19) | `value`, the plan |
  | `guard_clear`: clearing an app's shed (OverrideGuard, level `normal`) | `app` |
  | `undo`: undoing a change in effect on Home | `change`, its run id |

  StartPasskeyAssertion issues a challenge only for a purpose its action can take now: HomeState asks the guardrails
  (a decision that takes a proof on that item, a switch going up, an undoable change in effect, an offered restore) and
  the guard (an app whose status was seen
  with the capability), and the passkeys judge their own (a registration in the window that takes a proof; a removal of
  a registered passkey, never the only one). Otherwise it answers `purpose_closed`, or `last_passkey`, and no proof
  waits for an action that could not take it.

  VerifyPasskeyAssertion spends the challenge on the first answer that names it, a refused one included, checks the
  signature with the registered key and records the sign count, then answers a proof: 32 random bytes, valid once for
  2 minutes. HomeState keeps challenges and proofs only as hashes.
- **The proof's consumer** is the action the purpose names (the guardrails on Home's pages, §19). It hashes the proof
  before its transaction (`hashProof`) and, inside it, calls
  `consumeProof(hash, purpose, now)` with the purpose built from what the action acts on, never from the proof; the
  answer is `ok` or `proof_unknown`, `proof_expired`, `proof_used` or `purpose_mismatch`, and the first check spends the
  proof, a mismatched one too. A proof of a passkey removed since is unknown.
- **Removal** (RemovePasskey) takes a proof for that removal by any registered passkey, window or not, never removes
  the only passkey (`last_passkey`, checked before the proof is spent and again with it), and voids the removed
  passkey's unused proofs.
- **The audit.** Every registration, removal and proof answered writes one row to Home's audit (`ops_audit` via `home`:
  `passkey_registered`, `passkey_removed` or `passkey_proof`, with codes, ids and the passkey's label only; a proof's
  item in the row's item column). 事项 lists the registrations and removals of the last 7 days and the proofs of the
  last 24 hours (GetOpsInbox's `passkey_activity`, at most 20, newest first), and an item's record the proofs made for
  it.

The owner API answers a refusal with a reason: `PASSKEY_REGISTRATION_CLOSED`, `PASSKEY_LIMIT`, `PASSKEY_EXISTS`,
`NO_PASSKEYS`, or `PASSKEY_REFUSED`, `PASSKEY_REQUIRED` and `PASSKEY_PRECONDITION` (`last_passkey`, `purpose_closed`)
with the closed code in ErrorInfo's metadata `code`. The
ceremonies take no `request_id`: a repeated answer meets a spent challenge. Their bodies are why the API's body limit is
2 KiB. The authenticator's own prompt does not show the purpose, so a page that asks for an assertion shows it before
the ceremony and the proof's purpose after it. A backup leaves both tables out ([backup](backup.md)): a restored store
has no passkeys, and the owner registers again in a window. `web/src/lib/passkey.ts` wraps
`navigator.credentials.create()` and `get()` for these options and answers; `test/runtime/passkey.test.ts` runs the
ceremonies through the real Worker with a synthetic P-256 authenticator made in the test.

## 19. Home's pages

事项, 应用, 流程 and 备份 are the owner's view of the incident inbox, the apps, the flows and the backups, and Home's one way to do
what only Home takes (`worker/src/ops-home.ts`, `web/src/views/`). They read the inbox and an app's record through their
own owner API methods, never a cached view, and write only through the guardrails (§14) as the connection `home`, or
through the owner methods Home already had (the guard, the canary, the website sync): the owner behind Access, each
mutation checked for Origin and CSRF (§6) and carrying its request id, counted towards none of the owner's caps.

- **Every page's read** stands in the same words (`PageRead.tsx`): on its way, not read with 重试, or an older answer with
  自动更新失败 and from when it is. The age beside 刷新 is the shown page's own where Home's tick did not produce it (请求追踪,
  定时任务, 后台任务, 发布). A card, a line or a chart whose own answer is not there says 读取中 or 读不到, never 没有 or a zero.
- **事项** (`#/items`) starts with how the repairs themselves are, as facts: the assistant's last read of the brief, when
  a repair run last came and, only while it is so, that the repairs stand still, that a run does not answer or that the
  policy is not in force. Then come the parts, each item in exactly one of them:
  - 需要你: what waits for the owner, as the question or the step itself, what it costs and what happens without an
    answer. It is there only while something waits, and no group's filter hides it.
  - 现在少了什么: what the owner misses now, by what the error costs (its card's `loss_text`) and who has it.
  - 其余还没好的: the other open ones, with how many the answer left out.
  - 最近修好的, 先放着的 or 看过不用改的 (`#/items/state/<closed|shelved|harmless>`): 50 a page, the last one first. What
    recovered just now stands first under 最近修好的, while Home still watches it.
  - 这两周出过什么事: how many stood open each day, and one time axis with a lane an app: a band from an item's opening to
    its end or to now, coloured by what it costs. What Home and the repair run did is a lane of its own. The page reads
    the ended ones on until one ended before those days, and draws nothing before it has them all; shelved ones are not
    drawn.
  - 明细, one part at a time: 最近做了什么, by day; 开关; 提醒, Home's own reminders; and what the owner's passkeys did
    lately (§18), only while there is any. Above the two switches stand the changes in effect: an operation's, each with
    its end or 「直到你恢复」 and an undo where Home can run one (a shed so far, purpose `undo`); and a switch that the
    assistant or Home's own trigger lowered, until the owner raises it, as the brief lists it.
  - 还没开通: one quiet line of what never worked yet (§11).

  `#/items/group/<domain>` narrows them to one group's apps; the account's and Home's own items are the platform's.
- **One item** (`#/items/M-17`): the error by its card, what it costs, who has it, since when and how often in 30 days;
  the question or the step with its answers; the note, 先放着 and 关掉, each saying in its dialog what follows; what was
  tried (the last report in the run's own words, Home's operations and whether they helped); the errors that follow from
  it; its history; and its evidence (codes, metrics, times and ids as Home observed them, by their names).
- **提醒** (the strip) still answers without the inbox (§11) and is the part shown first while a reminder is open. Its
  reminders are counted and ordered by what the error costs the owner, by its card (`lib/signals.ts`): something now, a
  code without a card, something later, nothing. Each says that cost, and the step only the owner can take or that it
  passes by itself; a code without a card gets no sentence. While something waits for the owner, its quiet line says
  「有 N 件等你」 instead of 全部正常 and links to 事项; beside reminders it names the same count, which every page shows
  beside 事项 in the suite's bar. The count is 需要你's: an item whose error went away is not in it.
- **应用** (`#/apps`): every entry with a page on one time axis over two weeks, by the owner's group (an entry's `domain`;
  Home itself among 平台): how it stood (§21, §22), its releases as dots (§4.4; one that took more than one try stands out) and
  today's requests. A name opens the app's page, a mark the day it is on, in the window 总览 opens. Beside it who had the most
  requests today, who was not well for the longest and who was released most.
- **An app's page** (`#/apps/<entry>`; reminders and items link here, and a reminder about Home itself, an `ops` target
  without an entry, opens Home's page) stands beside the list of every app by group with how each stands (`AppRail`; on
  a phone it is folded above the page). Its head: its name, the entry's level with its reason (an ops-v1 app's own word on its health
  beside it where that differs; Home's own judged from its last tick, as the Worker judges it) and the ways to the app
  itself. Then its facts (its own number, today's requests, its open items, its signals), its two weeks on one axis (what it
  handled each whole day where the map counts it, how it stood, its releases, items, operations and backups), and three
  cards: its last backup with its copy and verification, today's errors, its last release.
- **An app's 明细**, one part at a time, 信号 first while something is wrong: 操作 (the catalog's operations its app.toml
  declares, each with its tier, how a run is undone, its daily
  limit, and its description and latest runs with who asked folded under 说明, and the owner's path where Home has one: the guard's shed, the canary and the
  website sync, the first two also when the record cannot be read; Home runs the others when an error's card names
  them); 信号 (its signals with their
  reminders and metrics, its modes and every counter, each by its Chinese name; first the entry's own reason when its signals do not show it, a probe's
  failure or a Worker's error rate; on Home's own page its own conditions, the strip's items of the source
  `dashboard`); 用量 (today's requests, errors and CPU of its Workers, and its storage resources); 历史事项 (its items
  in any state, newest first, as 事项's lines); 备份; and what the registry says about it (with Access and the flows it takes
  part in). Home's own page adds the passkeys, the 网站同步 page the website sync.
- **流程** (`#/flows`): every flow on one map, by group, a line a flow and a card a stage with its own fact and how it
  stands (部分接入 only in place of 正常, when Home sees fewer than half of its stages); beside it how long ago each flow
  last went through, how long the canary took and which stages were busiest today. A stage or a flow opens one window
  (`#/flows/<flow>/<stage>`): the flow's stages as steps, the canary's last ways where it has them, and the chosen stage's
  signals, numbers, hours and links.
- **备份** (`#/backups`): every app's backup as it reports it on one time axis, in 应用's order: a band from its last
  complete backup to now, coloured by its backup signals (ops-v1; Home's own from GetBackupStatus), its second copy and
  newest verification as dots, as GetBackupOverview answers them ([backup](backup.md#the-backup-overview); while it cannot
  be read, a line says so and its figures are —), and nothing for what is not reported. The apps that report none, and
  those whose status Home does not read (未接入监控, or probed or linked only), are named once with why. Three figures say
  how many have a backup of the last day, a second copy and one that was read back, with the oldest of each. A row opens
  its window: the times in full and why one is missing (已校验，未演练 when a verification passed: the backup was read
  back, no restore was drilled); an app's page shows the same under 备份.
- **后台任务** (`#/jobs`): every scheduled job the applications declare in their app.toml ([docs/jobs.md](../../docs/jobs.md)),
  by group on one time axis of seven days: each of its last eight runs by how it ended, and the next one. A job that
  runs more often than daily has a band over the days its record no longer holds, so they do not read as not run. The
  declarations are part of the build (`registry-jobs.ts`), the records are what each app's ops-v1 status held
  (`jobs`), so a job nobody tells of stands there as 看不到记录 and is named above. Below, how long each took against what one
  try may take, and the runs that needed another try or were given up, with why. A job opens its window: when it runs
  in the browser's clock, the next time, the last success and its last eight runs. Whether a job is late is the
  application's word (`Job.late`), never worked out here, and nothing is started from this page.
- **Decisions.** Say the step is done, answer a run's question, leave a note for the repair run, shelve until a day within
  the policy's bound (from the browser's local midnight of that day), or close with `not_needed` or `fixed_elsewhere`.
  Those that §14 leaves to Home take a passkey proof for exactly that item and decision (`decide`). The guardrails spend
  it last, after every other check and a dry run of the inbox's own decision, so a stale page leaves it unspent. After a
  refusal the page reads the item again, so the next decision is about the newest.
- **Storage recovery.** The link from 回收站 opens `#/apps/storage/restore/<namespace>:<manifest id>`. Opening it
  performs no write. The owner checks both identifiers and confirms with a passkey bound to that batch (purpose
  `restore_trash`). With an approved policy offering the operation, `RestoreStorageBatch` records the proof's use,
  request receipt and queued T2 run in one transaction. Only Home's page can request it. The existing queue sends
  `restore_trash` as `owner_home`. Storage checks the batch's current state and reports the outcome. A queued answer
  only confirms acceptance. The owner can refresh 回收站 for progress and resume cleanup there after the move.
- **The guard and the quota plan.** Forcing an app's shed is a click; clearing one takes a passkey proof for that app
  (`guard_clear`), and switching the active quota plan one for that plan (`quota_plan`): either changes what the guard
  sheds. HomeState spends the proof after the request id's replay and the guard's own checks.
- **Switches.** Down in one click (to any lower value, never above the value stored); up only with a passkey proof for
  that switch and value. The value in effect stays within what the policy's state allows; the page says when it caps the
  value stored.
- **Passkeys**, on Home's own page (应用 › 个人控制台). The registered ones by label and time (no authenticator model),
  each removable with a proof for its removal, the only one never (the panel suggests registering a second, such as a
  security key); this device's registration only while the deployment's window is open, proved first by a registered
  passkey once there is one (unless the recovery is on, which the panel warns of), and otherwise one sentence on
  opening it (the variables are in setup).

Every page states the purpose before a ceremony (the authenticator's own prompt does not), and a refusal is its closed
code as a sentence: OPS_REFUSED for the guardrails' (`item_changed`, `policy_unavailable`, ...),
PASSKEY_REQUIRED for a proof's (`passkey_required`, `proof_used`, `purpose_mismatch`, ...), PASSKEY_PRECONDITION for an
action a proof cannot be asked for now (`last_passkey`, `purpose_closed`), with the code in ErrorInfo's metadata. What a
run wrote and the owner's relayed words are shown as plain text, bounded as the inbox stored them and marked as whose
they are. An error's words are its card's and an operation's its app's (app.toml).

| Read | What it holds | When |
| --- | --- | --- |
| GetOpsInbox | At most 50 open items with a count of the rest (what costs something now first, then what waits for the owner, then the longest open), 50 not set up yet, 12 of the latest writes, 20 changes in effect, the switches, how the repairs themselves are, the passkeys' last days | Once on any tab for the count beside 事项; every five minutes while 事项 is shown |
| GetOpsItem | One item in full: evidence, card, report, what follows from it, 20 rows of its history, its openings, the decisions open now and which of them take the passkey | While its page is |
| GetAppRecord | At most 16 operations with their 3 latest runs each, and 20 items with a count of the rest. An entry the registry does not have is NOT_FOUND | While the app's page is, every five minutes |

`/ops-owner`'s answers for what only Home takes point here (`/#/items`). `test/ops-home.test.ts` checks the answers on
HomeState's schema; `test/runtime/ops-home.test.ts` runs the decisions with a synthetic authenticator's proofs, the
switches, the refusals, an app's record and the CSRF checks through the real Worker.

## 20. Usage history

HomeState keeps each quota line's UTC days, windows of expected usage, and what it judges on them
(`worker/src/usage-history.ts`); 用量 shows them (§19's pages' sibling, `web/src/components/UsageBoard.tsx`), whose
requests they are added up by the owner's groups or by app, as the page is switched. A group opens its apps, an app its
Workers. Nothing
here calls a provider: the days come from the one GraphQL read a tick already makes (§4).

| Table | Contents and bound |
| --- | --- |
| `usage_days` | One row per quota line and UTC day: what the account used that day, the read's time, its three largest consumers by app (a Worker's or a registered resource's entry; a Workers AI model or an unregistered key stays its key), and whether a window overlapped it (written with the day or by a later window, so it outlasts the window). Kept 400 days |
| `usage_windows` | Windows of expected usage: a line or every line, start and end, the extra expected (one line only), who registered it and the run that did. At most 8 open or still to come and 16 rows in all (the oldest ended make room); kept 35 days after their end |

**Days.** A day is written once, when the first successful read of a later UTC day replaces the day's last read. A day
whose last read came more than an hour before its end (failed reads, a restore) is unknown (null), and so is a
period-total line's next day; a known day misses at most its last hour. A line Cloudflare reports per day (Worker
requests, D1 and Durable Object rows, Durable Object requests and duration, Workers AI neurons) is that read's value.
Workers CPU (Paid's billing period) and R2 operations (the UTC month) are read only as a period's total: their day is
the growth since the day before's row, its consumers the growth of those in both days' five largest, the total itself
on the period's first day, and unknown (null) without the day before. Storage rows are sizes and have no days. The
Alarm prunes both tables with the inbox's and the guardrails' retention.

**Baseline and anomaly.** A day's baseline is the median of the same weekday in the four weeks before it; without all
four nothing is judged, so the first four weeks only forecast. A complete day above three times a baseline above zero
is high; with no window of its line (or of every line) overlapping it, it is an anomaly. Yesterday's anomalies are the
digest's `cloudflare` `<line>_anomaly` (warning; `used`, `baseline`, `ratio`) for the day after; what follows is on that
error's card (§11).

**Forecast.** For each monthly row of the active plan (Paid's billing-period rows; on Free only R2's UTC month) on a
fresh read: the rate is the mean of the last seven complete days (at least three known), each without what the windows
expected that day; what is left is the allowance less the use so far less what the open and future windows still
expect before the period ends; the days left walk the windows' starts and ends, so a window's extra counts as it falls
due. Running out before the period ends is the digest's `cloudflare` `<line>_exhaustion` (warning; days left, the
period's days left, the rate, the remainder at the period's end, the windows' extra, the windows open now and, with
one, the remainder when the last window ends). On Paid a line with today's forecast no longer raises the straight-line
`<line>_projected_high` ([limits](limits.md)), which knows no windows; that item stays for a line without one (fewer
than three known days). A tick, a usage refresh, a window's change and a plan switch compute them again into
`usage_forecast` (`state`); only today's count. Durable Object requests come first: in the forecasts, the history's
default line and the brief's headline, which names the line that runs out first (one that lasts its period counts the
reset and how long a whole allowance lasts at its rate, at most one more period), so a period's last week never reads
as running out. `HomeService.ReadUsage` answers the forecasts beside the usage for the background callers that yield
on it.

**Windows.** The owner registers one on 用量 (AddUsageWindow): from no earlier than the UTC day a week back (to explain
a day already over) to before thirty days ahead, at most fourteen days long. Home's operation `usage_window` (§12; T1,
ends by itself within 72 hours, no target) registers one for the assistant's `ops_command` (`tighten` of it, or the
`usage_window` kind with its hours or end), or for an error whose card names it: to
the run's end, for the line the run's item is about (a `cloudflare` item `<line>_...`) or every line, without an amount;
from the run's start, or, run from a line's anomaly item, from the start of the UTC day that item is about, so the
window explains it and the item clears. No other usage item clears by a window: an exhaustion item only counts the open
ones, and a `_high` or `_projected_high` item reads the allowance itself. EndUsageWindow ends an open one now, its extra
cut to the part it lasted, or removes one still to come; one an operation registered is then no longer a change in
effect. It has no undo of its own: its line in Home's changes in effect links to 用量, and `ops_command`'s undo of it
answers `not_yet_available` (§14). A window changes only what Home reports: the days it overlaps open no anomaly item
and the forecast counts its extra. It starts, stops or cancels nothing, and the guard's shed (§5.3) keeps its own rule;
an exhaustion item carries how many windows are open, for whoever looks into it.

**用量.** The tab at `#/usage` (`#/cloudflare` still opens it): the plan's facts (that all allowances last is said, here
and on 总览, only from a fresh reading), then every allowance as a bar with the share of the period gone beside it and its
forecast, whose requests today's are, and each app's requests of the last 28 days. An allowance's window shows its days
(28, 90 or 400; the baseline of each, high and explained days marked, today so far apart) and what is left; an app's its
Workers; a day's who used the most. Under the charts, one at a time: the Workers, the resources, the configuration
check, the windows of expected usage with their form, and the plan.
GetUsageHistory (one line, the days asked, the windows, today's forecasts and anomalies) is read while the tab is shown,
every five minutes like the views; it reads at most the days asked plus four weeks and the windows, never the views'
budgets. AddUsageWindow and EndUsageWindow are owner mutations with Origin, CSRF and a request id (USAGE_WINDOW_LIMIT at
eight). `test/usage-history.test.ts` checks the days, the judgements and the windows on HomeState's schema;
`test/runtime/usage-history.test.ts` the owner API, the readUsage read and the CSRF checks through the real Worker, and
`test/runtime/op-queue.test.ts` the operation through the queue.

## 21. Status history

HomeState keeps how each monitored entry stood through the day (`worker/src/status-days.ts`), so a page can show days
side by side and one day's course. The tick writes it last, from the same states the home view shows
(`evaluate.ts` `entryState`); it calls nothing.

`status_days` holds one row per UTC day: per entry 48 letters, one per half-hour slot (`o` ok, `h` held, `w` warning,
`u` unknown, `c` critical, `-` for a slot no tick wrote), and how many ticks each reason held (at most six reasons; the
rest count as `other`). When two ticks fall in one slot the worse state stays. An entry without a level of its own (a
link, an unmonitored one) is left out, and an owner's refresh between ticks writes nothing. Beside them stand the
status's daily counters, those named `…today…` or `…24h…` (at most sixteen), each at the highest value a tick read that
day. With each stored day Home also keeps a half-hour reading (`ticks`) of each mapped daily and rolling counter. A
rolling counter contributes its last reading to a completed day's chart. Its week uses the current reading and the same
UTC slot on the previous six days, falling back to the saved daily high when a reading is missing. Gauges show only the
current value.
A status read on an earlier day adds none. A tick reads and rewrites that one row. The Alarm deletes days older than 90 days. `test/status-days.test.ts` checks it on HomeState's schema.

## 22. The overview

**总览** (`#/`, [`OverviewView.tsx`](../web/src/views/OverviewView.tsx)) is the whole system on one screen: the system map
over the apps every other stands on, every app's last fourteen days, one cell a day and by group, and five small cards,
what the models cost in Model Router's budget cycle and where the cycle will end, the Cloudflare allowances that lead, the releases of the
last days, how old every backup is and how many of the assistant's runs are done today (§6.1). Dots travel the map's
lines, closer together where more went along in the period shown; a stop that
is broken turns red, and its lines with it, and nothing moves on them. It lists nothing to do. A click on a stop or a day
opens one window: how much went through the stop by the hour or the day, how it stood, a picked day by the half hour,
what was wrong with it (how long, when no item says why), and the way to the app and its page here. A day that was unread
or unwritten for longer than it was fine is not drawn as fine. Home's own entry counts among the apps, and while its
checks do not run (`tick_stale`), 总览 and 应用 say first since when: every mark is as old.

The first line names up to two affected apps. Interruptions come before warnings, then the page's order applies.
Pressing a name opens the same app window as its row in the fourteen-day chart. The counts still cover all apps,
including those with no fresh status.

GetSystemOverview ([`system-overview.ts`](../worker/src/system-overview.ts)) answers it from what the ticks stored; it
calls nothing and writes nothing.

- **How each entry stood**: the letters of §21 for fifteen UTC days, today included, so fourteen of the owner's days always
  lie within them. Half hours before the ticks recorded anything are filled from the inbox: an item
  that costs the owner something from its opening to its last sight, every other one as ok. An entry's last twelve episodes come from the same items.
- **The map** ([`system-map.ts`](../worker/src/system-map.ts)): stops in columns, from the owner's sources to what comes out,
  the links between them, and the base under them. The public apps' stops are in that file; a private app's come with the
  private registration (`private-catalog.ts` `map`), checked against the entries it may name; where one stands on a row a
  public app has taken since, its rows move under the public ones. A stop names the ops-v1
  counter its amount is read from (`MapReading`): one that counts up over a UTC day, one that is the app's own last 24
  hours, or a gauge. A link carries what the stop it reaches counts unless it names its own reading, or none.
- **The amounts**: the last 24 hours, the last seven days, up to thirty days and the last 24 hours by the hour. Today's part
  is the counter's own; yesterday's is what it still grew after this time of day, from the half-hourly values the tick
  keeps of the map's counters with each stored day (`status_days`, `ticks`), and before those exist its total spread
  over the day. By the hour, a tick's growth counts for the half hour before it, when it came in.
- **The budget cycle's model cost**: Model Router's own estimate per provider, from its status. The page takes the cycle's
  length and what is left of it from the same status (`budget_cycle_days`, `budget_cycle_days_left`): only the Router knows
  when a cycle starts.

`test/system-overview.test.ts` checks the folding, `test/private-catalog.test.ts` the private part's bounds and
`test/runtime/digest.test.ts` the answer from HomeState's stored days.

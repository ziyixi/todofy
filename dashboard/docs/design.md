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
| `worker/src/index.ts` `HomeUiApi` | The pages' API for the entry programs call ([programs](../../tools/programs/README.md)); approvals, passkeys and whatever opens more stay on the page (`EFFECT_PAGE_ONLY`) |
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
| `worker/src/items/` | The incident inbox: its tables and value checks, store, projection, state machine, audit and brief builder (§11) |
| `worker/src/ops-policy.ts` | The ops agent's compiled policy: strict reader, registry cross-check, effective switches and what the inbox and the brief take from it (§13) |
| `worker/src/settings.ts`, `fix-splits.ts`, `private-signals.ts` | D1 settings and the last policy, directory splits and private apps' error cards HomeState accepted (§13) |
| `worker/src/signal-cards.ts`, `registry-signals.ts` | Every error's card, generated from the apps' `app.toml` ([Signals](../../docs/service-catalog.md#signals)), and how one is looked up; a test fails on a code Home raises without a card |
| `worker/src/guardrails/`, `op-queue.ts` | The guardrails' write paths, tables and switches, Home's self-test item, and the queue that runs the runs they accept (§14, §15) |
| `worker/src/ops-agent.ts`, `ops-report.ts`, `ops-calls.ts` | OpsAgentApi and OpsReportApi, and what HomeState answers them (§16) |
| `worker/src/views.ts`, `evaluate.ts`, `idl.ts` | Current view evaluation, typed wire output and IDL-derived bounds |
| `web/` | Chinese owner UI, generated client and same-origin transport |
| `proto/dashboard/ui/v1`, `proto/dashboard/mcp/v1`, `proto/dashboard/ops/v1` | Owner API, private cached-read contract, and the ops entrypoints' contract |

Tool versions and workspace dependencies come from the root locks and Bazel module. Worker and UI consume
`@ziyixi/proto` and `@ziyixi/edge-auth` through declared workspace/Bazel dependencies.

## 2. Configuration and observations

Home has one SQLite-backed Durable Object, HomeState instance `home-v1`, static assets and a half-hour cron. Its one D1
database (`DB`) holds the ops policy (§13) and directory splits (§4.3). Its R2 bucket, `home-backups` (`BACKUPS`), holds HomeState's
own backups. Ops bindings address each producer's named entrypoint; Home binds no Tasks entry that creates tasks. The
website relay has a separate WebsiteSync contract, and Personal MCP a read-only AssistantRecords (§6.1). Fleet projects
VPS observations; Home does not command a VPS or use business APIs to infer success.

`app.toml` names every service Home calls with its limits; the ops ones are generated from the apps' entries. HomeState
runs one tick, one Alarm step and one write at a time, so it waits at most 30 s for its bucket and 5 s for the pushed
settings: one store or app that never answers delays a round and stops nothing else.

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
| `ops_rounds`, `ops_runs`, `ops_tokens`, `ops_requests`, `ops_fix_locks` | The guardrails (§14): rounds and the operation ledger kept as long as the audit (each run with its dispatch by the operation queue, §15), at most 2,048 rounds; at most 256 one-time tokens (never backed up), 1,024 request ids for two days, one fix lock per item |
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

A tick polls due statuses/probes, updates usage, reads a few GitHub Actions workflows in turn and every failing one (§4.1), the merges of one watched path (§4.2), one tree of the repository's layout (§4.3) and one read of the production ledger (§4.4), applies guards, advances
the canary, updates the digest and prunes bounded history. It never calls R2: only the Alarm backs HomeState up. Each Ops request has a ten-second timeout; GraphQL has fifteen seconds. `outboundPerTick()` derives
the ceiling from the registry, including bounded drift work; runtime tests enforce it.

Ops statuses are attempted at most once per ten minutes across cron, refresh and manual actions. Results are
leniently decoded with the shared codec and stored only as declared wire fields. Oversized results above 32 KiB are refused. Unknown fields are dropped;
unknown open-list codes remain readable, while invalid values and unknown closed-enum states fail as
`invalid_output`. Inputs are checked strictly before transmission. Failures become bounded codes, never remote
text. One failed source does not erase another source's evidence.

The frozen [reviewed query](../worker/test/fixtures/usage-query-reviewed.graphql) preserves the September 29
field/filter baseline, the September 30 Workers AI dataset addition and the reviewed Worker row cap of 50 from the
original design. On November 2 the Durable Object and R2 storage caps rose from 10 to 25 and the R2 operation cap
from 50 to 250, above the account's 13 object classes and 14 buckets (R2 operations are one row per bucket and
action, free actions included). Only `limit` values changed and rows stay unordered; no `orderBy` was added
because none was checked on the live account. A dataset that fills its cap is still shown as a lower bound.
`usage.test.ts` compares the runtime query with it verbatim after whitespace normalization.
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
([`run-jobs.ts`](../worker/src/run-jobs.ts)), at most `ACTIONS_JOB_READS_MAX` (two) a tick; so a tick makes at most
`ACTIONS_CALLS_PER_TICK` (eight) GETs, in `outboundPerTick()`. A failed read ends the tick's reads, but one of jobs only
leaves them unknown until the workflow's next read. Only the runs GitHub starts by itself (`push`,
`schedule`, `workflow_run`) count, and a run of theirs that someone dispatches is neither a failure nor a recovery; an
entry with `events` (the private operations: `schedule`) is read for that event's runs only. The one exception is a
dispatch by a workflow's own job token (`github-actions[bot]`): the reconcile check that Infra auto apply starts after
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

The agent's read of these items (§4.3) names the workflow file as the fix scope (`.github/workflows/<file>`, the
directory for the schedule, disabled and no-machine warnings), which the policy guards: the unattended fix run reads the failed
run's log at the job and step the item names, explains a cause a merged or open change already fixes, and hands any
other to the project, never re-running a workflow itself.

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
without the token, and a full read whose window holds one reports even when no reason is listed.

### 4.3 Repository layout for fix scopes

The ops round cannot read the repository, and Home approves a code change itself only when its scope touches no guarded
path (§11, approval by the policy; §14). So that the round can still name such a scope, a tick makes at most one more
GET with the same token and repository (`LAYOUT_CALLS_PER_TICK`, in `outboundPerTick()`,
[`repo-layout.ts`](../worker/src/repo-layout.ts)): `main`'s top-level tree, or the whole tree (`main:<dir>`, recursive)
of one top-level directory that is named like a rule's item source and holds a guarded path without being guarded
whole; of those not read for six hours (a directory's also as soon as the policy's hash changed), the one tried least
recently. Nothing is read without the token or a loaded policy. Of an answer, read up to 1 MiB without following
redirects, Home keeps only the top-level directories' names and, per such directory, its split: the directory broken
down along the way to its guarded paths into the files and directories that touch none (at most 128, sorted,
`truncated` past that), with the policy hash it was split under; never a SHA, a size or a URL. A directory `main` lacks
is kept as absent. A failed read waits as §4.1's do.

The agent's `readItem` carries the result as `fix_scope` for the item's app (its source): the directory itself when it
holds no guarded path, nothing when the policy guards it whole, otherwise the kept split with every path checked against
the policy again (one a newer guarded path touches is left out until the next read). It is null without a policy, a
directory of the app's name or a layout read within two days. An item of a private registration entry gets its app's
directory instead, as the private catalogue names it (`fix_roots`, `private/<dir>`, from the parent's
`.github/scripts/private_catalog.py`): whole when no guarded path touches it, nothing when one covers it, otherwise the
split the parent wrote, each path checked against the policy again as a public split is (`repo-layout.ts`
`privateFixScope`, at most 256 of them, `truncated` past that); without a split, nothing Home approves itself, since
Home reads no private tree. The splits are a setting of their own, `fix_splits` (`worker/src/fix-splits.ts`), which
reaches Home as the policy does (§13): `tools/service-catalog/fix_splits.py` writes every app directory's, whole, from
the private checkout's tracked files and its ops policy's guarded paths, and its port of the path semantics answers the
same shared cases as `rules.ts`. The table grows with the private tree, so it is no part of the private registration,
whose bound is 32 KiB; over its own bound of 256 KiB it is refused, never cut.
It is information only: approval still checks the scope the plan names, and the fix
run's gate and the merged-commit check still refuse a guarded file. An approval by the policy also needs every path of
the scope under a top-level directory of the last fresh read or a private entry's directory, so a scope that names no
code (an entry's id, say) stays with the owner; without a fresh read that is not judged.

### 4.4 Production ledger for 发布

The Deploy state workflow records what production runs on the repository's `deploy-state` branch
([CI/CD](../../docs/ci-cd.md#desired-and-observed-state), `tools/deploy-state`): `checks.json` (main's newest decided
CI run with each unit's deploy job, a newer run still going, the newest reconcile, Infra apply and Infra auto apply),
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
GitHub. The page has no control of any kind: what is behind converges by itself or is a fix run's.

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

The digest is Home's list of current warning and critical conditions; it is never sent anywhere (Home sends no mail,
§5.6). Each tick, refresh,
guard override and plan switch rebuilds it from the stored observations. Items are deduplicated by source/code and
sorted by severity/source/code; `since` comes from producer evidence or the first active observation. Codes,
numbers and times are the only content. `tick_stale` reports Home's own stopped ticks; `backup_stale` (critical) and
`backup_failed` (warning) report its own backup, `backup_verify_failed` (warning) its last failed verification, and
`second_copy_failed` and `second_copy_stale` (warnings) its second copy ([backup](backup.md)); the `actions_*` warnings
report GitHub Actions on `main` (§4.1). `vault_copy_stale` (warning, source the app or `dashboard`, metrics
`credentials_unmatched`, `credentials_reported`) reports a credential an app or Home holds whose fingerprint
(contracts/ops-v1 `credentials`) the owner's offline copy lacks, and `vault_copy_unchecked` (warning, source
`dashboard`, metrics `credentials_reported`, `fingerprints_invalid`) that Home has no readable copy of the copy's
fingerprints (the optional Worker secret `VAULT_FINGERPRINTS`) while some app reports one; both compare fingerprints
only (worker/src/vault-copy.ts). `capability_unreported` (warning, one per source, metrics `backup_unreported_hours`,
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

### 5.6 Fallback mail

Retired on 2026-12-08 at the owner's request: Home sends no mail. (It mailed the owner when the assistant stopped
reading the brief, the agent missed its rounds or a critical item went unread for two hours, at most three a day.)
Home's stopped ticks, unread briefs and critical items show in the brief and on Home only.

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
| Inbox pages | GetOpsInbox, ListOpsItems, GetOpsItem; DecideOpsItem, SetOpsSwitch, UndoOpsChange, ClearOpsIncident through the guardrails as `home`, each with its request id, an approval, a switch raised and an incident cleared with a passkey proof (§19) |
| Usage history | GetUsageHistory (one line's days, the windows, today's forecasts and anomalies); AddUsageWindow and EndUsageWindow, each with its request id (§20) |
| Storage recovery | RestoreStorageBatch queues a single batch after the owner confirms it on Home with a passkey (§19) |
| App record | GetAppRecord: an app's catalog operations with their latest runs, and its items in any state (§19) |
| Backup overview | GetBackupOverview answers Home's own backup and each ops-v1 app's as its last stored status reported it, each as common.backup.v1's BackupStatus: one entry per app, no app call; refused while a restore is unfinished ([backup](backup.md#the-backup-overview)) |
| Job overview | GetJobOverview answers every scheduled job the applications declare ([docs/jobs.md](../../docs/jobs.md)), each with the record its application's last stored status held and Home's own: no app call; refused while a restore is unfinished |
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
signal it is about. What waits for the owner is a task in Tasks and an item on 事项.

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
same incident. Fresh confirmed recovery followed by recurrence may create a new occurrence; an unavailable source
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

## 10. Checks and release

`bazel test //dashboard:check` covers the original unit, UI, runtime, CPU, tooling, compiler, lint and budget checks.
`bazel build //dashboard` produces the canonical release archive. Synthetic fixtures and loopback providers exercise
service failure, guard hysteresis, canary transitions, digest items, reminder control, drift and wire conformity.

Publication uses the tested archive through the shared main-only release pipeline, with existing hostname,
credentials, ordering and reconcile gates. A local check or branch build is not production verification; dated
records are in [verification.md](verification.md), and active work/release acceptance is in root HANDOFF.

## 11. Incident inbox

HomeState keeps an incident inbox beside its reminders (`worker/src/items/`): one item per incident, with its state,
evidence, fix plan and audit. The agent and the assistant act on it through OpsAgentApi (§16), the owner on Home's pages
(§19), and every write of theirs goes through the guardrails (§14); HomeState projects the items and the Alarm prunes
them. No view reads the inbox (Home's pages read it through their own methods), so the view budgets of §6 are unchanged, and the strip, its occurrences and the
private read of §9 answer exactly as before (`worker/test/home-read-golden.test.ts` pins them byte for byte).

| Table | Contents and bound |
| --- | --- |
| `ops_items` | One row per identity: app, signal code and object (a plan or resource id, `''` for an app-wide condition, never one run's id). Its number is the `M-<n>` the owner names; AUTOINCREMENT never hands one out twice, and a restore skips 10,000 past the backup's. Severity (and when it became critical), state, etag, condition signature, first and last sighting, attempts, verdict times, evidence, fix plan, approval, the owner's relayed note, expected signals and their link. At most 1,024 rows |
| `ops_audit` | One row per write through a connection, a refused one included: connection (`ops`, `ops_owner`, `home`), lease or request id, item, rule, operation or event, bounded parameters, result and verification |
| `brief_reads` (`state`) | Only the brief's last read time |
| `item_sightings` (`state`) | The conditions ticks saw without an open item, waiting to open one (below): first and last such tick and how many saw it, at most 256, each dropped once it was not seen for the policy's sighting window |

**Projection.** `runDigest` projects the same finalized digest items the strip reads, after the strip's occurrences,
and the strip's observed reasons (a tile, a flow stage or a Worker's error rate, before the owner's dismissals; one
item per source and code, the most severe), plus Home's own `ops_policy_invalid` while the policy is missing or
invalid (§13). A condition without an open item, a new identity or the return of a closed item whose condition had
recovered, opens it only once it persisted: under the policy's `debounce` (§13) that many later ticks must see it
again (one by default, so a condition a tick saw and the next found gone never opens an item; a code may have its own
number, 0 for at once). Only ticks count, each once: a refresh may read again what the tick read. The sightings add up
while each comes within the policy's sighting window of the one before, so a condition that keeps coming back between
ticks still opens its item, and they wait in `item_sightings`; meanwhile a closed item stays as it was, and a new item
records its first sighting as `first_seen`. A closed item whose condition is still present but changed its signature
opens again at once. Without a valid policy, or under one without `debounce`, every item opens at its first sighting.
A new identity opens a `new` item. A present condition refreshes the evidence; one that did not change writes only its
last sighting, at most hourly (rows written are a daily quota). An error rate's evidence is its Workers' numbers of the
UTC day so far (`evaluate.ts` `errorRateMetrics`: requests, errors, error percent, the errors split into
`script_exception`, `client_disconnected` and `exceeded_resources`, and the same for their Durable Objects as `do_*`),
so its item is written at each tick while it lasts, and whoever reads the item after the day ended still sees what kind
of error it was; the numbers are not part of the signature. A changed signature (the strip's own) takes a new etag,
and a rise to critical records when, as does the return of a critical condition on an item that stayed open, so the next
brief names it. A closed item opens again when its signature changed or its condition recovered in
between; a harmless one when its signature changed or its verdict's validity ended. Its attempts stay; its plan goes
with the verdict and the approval, because all three were about the last episode. A
`workload_job_failed` that names a failed job the item's evidence did not (`jobJoined`) counts as such a change too: one
item holds every failed job of an app, and a verdict on one job must not hide the next. The evidence's `joined` time
(新任务失败于) says when a job last joined the others, and the item's page names the jobs that fail now. A fix run's explanation only covers the jobs its handout
named: when `joined` is later than the handout, the item opens again with the report (`reopenJoined`). Evidence without
that time was written before 2026-12-22, when nothing told what a verdict on it had covered, so such an item opens once.
A job that recovers, or whose failure only gives another reason, changes nothing.
An absent condition counts as recovered only by the strip's own rule, with the same present conditions, except a
Newsletter batch (`newsletter_unknown`, `newsletter_side_effect_unknown`): the strip keeps a dismissed batch through a
zero count, so its item recovers instead once a fresh status shows none of its own records left (for the side-effect
batch, no delivery or packet record; interrupted activities and workflow attempts never warn, so they never
hold it open). A shelved item returns to `needs_owner` when its shelving ends, or at once when its condition rises to
critical or another job joins its failed ones: the owner set aside something else. An item opened by a signal another
item's operation declared as expected is linked to that item while the expectation holds.
At capacity the oldest recovered item closed more than the policy's attempt window ago makes room, so a recurrence
keeps its attempts; without one (or without a valid policy) a condition waits. A recovered condition's item records
when (its evidence's `recovered` time, 恢复于). An item in `new`, `in_progress`, `needs_owner`, `approved_pending_fix` or
`fixed_pending_verify` whose condition has stayed away six hours since then (`RECOVERED_CLOSE_MS`) is closed with the
reason `recovered`, once a full brief read came after it opened or turned critical: a problem that went away by itself needs no one to
close it, and its return opens the item again with its own evidence. The brief names no such item (below), so that
read does not show it to the owner: it keeps even an incident of the night on Home's pages, quietly, until the owner's
next report has come. A security item closes this way too (since 2026-12-12: nobody need close a problem that went
away by itself, and the brief listed it in full while it was present), an item the owner returned with a note waits
for the round, an owner's question has no condition and never closes this way, and nothing closes without a valid
policy. An approved code change goes unused then: until 2026-12-22 such an item stayed open and kept a place among the
fixes to do, before problems still there. From the recovery on no fix run is handed it (§14, `fixOutlived`) and the
brief's count of waiting fixes leaves it out. Home closes none while a fix run holds its lock, whose report is still to
come, and a security item's approved fix stays with the fix runs: a signal that went quiet does not show that the gap is
closed. Until it closes, an item whose condition recovered (`active` false on an item with a condition of its own:
`conditionRecovered`) while Home has a valid policy (`awaitsClose`) asks nothing of the owner, even in `needs_owner`:
事项 lists it under its day, not among those that wait, the strip's count does not include it (§19), and the brief
neither lists it nor speaks for it. Without a valid policy such an item counts as waiting on Home's pages, as
nothing closes it then, but the brief does not list it either: the assistant asks nothing about a problem that went
away. Home's own guardrail codes and `backup_verify_due` count as recovered whenever they are absent, also when their
facts were not judged (`agent_missing` while the agent is off, `backup_verify_due` under a draft policy or when the
backups could not be read), so such an item goes quiet then too. A failed projection writes nothing and the digest goes
on.

**State machine.** Every change is one edge, taken from its state by its actor; any other event is refused with a code
(`invalid_transition`, `actor_not_allowed`, `item_changed` for an older etag, `plan_incomplete`, `plan_not_found`,
`plan_changed`, `not_approvable`, `target_mismatch`, `op_not_allowed`, `condition_present`, `invalid_input`, and the policy's
`rule_mismatch`, `policy_unavailable`, `policy_draft` of §13). The agent writes through
`ops`, the owner through `ops_owner` or Home; Home's own events (a reopen, a shelving's end, a recovered close, an
approval by the policy) are actor `system`, never a connection, and leave no audit row (the item's times record them)
but the policy's approval, audited as `auto_approve` via `home`. `verified` needs the condition to have recovered,
or the closed item would hide a persisting condition until its signature changed. A failed verification voids the
approval it used: one approval, one run. A runtime operation of a plan acts on the item's own app, or on the app the
item's rule names for it (Home's own operations for any app's item: `op_not_allowed` for an operation the rule does not
name). An audit row's verification is recorded only for a `verified` or `verify_failed` that was taken.

```
new ──start──▶ in_progress ─┬─fixed──────────────▶ fixed_pending_verify ─verified──▶ closed
                            ├─harmless (reason)──▶ harmless (its rule's validity)
                            └─escalate (plan)────▶ needs_owner
fixed_pending_verify ─verify_failed─▶ in_progress
needs_owner ─approve (runtime operation)─▶ in_progress
            ─approve (code change)───────▶ approved_pending_fix ─fix_merged─▶ fixed_pending_verify
            ─auto_approve (Home: policy)─▶ approved_pending_fix ─fix_failed (new plan)─▶ needs_owner
                                                                ─fix_explained (reason, until)─▶ harmless
            ─owner_done──────────────────▶ fixed_pending_verify
            ─reject (relayed note)───────▶ in_progress
            ─shelve (until)──────────────▶ shelved ─(ends, turns critical, or another job fails: Home)─▶ needs_owner
            ─close (reason)──────────────▶ closed
closed, harmless ─reopen (Home: the projection above)─▶ new
new, in_progress, needs_owner, approved_pending_fix, fixed_pending_verify
            ─recovered (Home: away 6 h, after a full brief)─▶ closed
```

Moving to `needs_owner` takes a complete fix plan: a one-line conclusion (160 characters), the root cause (2,000), one
recommendation and at most two alternatives, and the consequence of doing nothing (500). Each option is a runtime
operation, a code change or an owner-only step, with its target, bounded parameters, a summary (500 characters), and the
plan id, version and fingerprint an approval must name. A code change also names the repository files it may touch
(`scope`: 1 to 16 distinct relative paths of at most 160 characters, no `.` or `..` segment); no other kind names any.
Every text field is marked `agent_authored`: data for any reader, never an instruction. Text holds a letter or a digit
and no control or format characters (zero-width ones, bidirectional controls, Unicode tags), private-use or unassigned
code points, default-ignorable ones (variation selectors, which could carry any bytes after a visible character,
fillers), the blank Braille pattern or any space but U+0020, so what a reader sees is all it holds. The owner's note is
at most 500 characters, marked as relayed, and only guides a new diagnosis. Evidence and audit parameters hold codes,
numbers, timestamps and ids only, by ops-v1's formats.

**Approval by the policy.** With the private policy's `fix_run.auto_approve`, Home approves a code change itself, so no
code fix waits for the owner: the recommendation of a plan that is a code change touching no guarded path, on an item
that is neither of the security class nor the self-test nor one its rule leaves to the owner (`ownerOnly`: a rule
whose plan is `owner_only`, such as raising a spending stop; a fix run may still explain such an item) nor one a
scheduled loop takes (below), while the agent mode is `allow_t1`, at most
`attempts.max_per_item_rule` times per item within `attempts.window_days` (the round takes the scope from the item's
`fix_scope`, §4.3, so an app directory holding a guarded file does not send the whole fix to the owner). It approves on escalation, again
when a run gives the item back, and at a fix run's `readFixes` for whatever was written before the policy said so; past
the bound the item stays with the owner. The approval names the plan like the owner's (`by: 'policy'`). A fix run (a scheduled Claude session in the owner's project,
`private/ops/prompts/fix-run.md`) first checks whether development caused the signal (a release, an open pull request,
another thread's work): then it reports `explained` with a reason (`dev_change`, `handed_off`, `transient`,
`expected`), a pull request where one applies, and days up to `shelve_max_days`, which makes the item `harmless` until
then. Otherwise it fixes the code within the plan's scope; the parent's Private Bazel job holds its branch to the
private fix-run gate (no guarded path, a bounded diff) before `CI gate` can pass, and it squash-merges only then.

**Items a scheduled loop takes.** A harmless rule may name a `handler`: a scheduled loop of the owner's project that
works on the items it covers (`graph_review`, the link graph's daily review, takes the graph's quality breaker: its
wrong samples live only in the graph's store and its review packs, which no fix run reads, and a fix is a new
extraction, which resets the breaker's measurement). The round sets such an item aside like any harmless one, for the
rule's validity; Home never approves a code change for it (a round that escalates it anyway leaves it to the owner), and
the brief lists it apart (`loopOf`, below).

**Brief.** `buildBrief` assembles what the assistant reads: the items needing the owner (at most 20, with their
approvable options' ids and fingerprints, when each opened, and who takes it now: `handler` `fix_run` with `next_fix_run_at` when
the next fix run's handout takes it, to explain or hand to a project thread, or `owner` for a security item, an
owner-only step, the owner's own question, one a fix run looked at within a day and left, or no fix run scheduled), the open critical items that opened or became critical in the window (`new_critical`, at
most 20, with id, app, signal code, open state and age, so a light read can name what triggered `new_critical` before an
ops round moves it to `needs_owner`), the window's activity (at most 50 successful writes, their counts, and the refused ones
counted by code only, so that no stream of refusals, a caller's without a lease among them, pushes a write out; a
refused run names an operation of the catalog, or `op_unknown`), the changes in effect, health and headline facts, the
window's CI and infrastructure merges (§4.2, at most 20, newest first), the fix runs' work in the window (`fixes`: at
most 20 approvals by the policy, merges, explanations with their reason and failures, newest first, each with its
item's state now and, set aside, until when; the count of approved code changes still waiting for a fix run and when the next fix-run
window opens), the items set aside because a scheduled loop takes them (`handed_off`: at most 20, by number, with the
loop, when each opened and until when; information, never a reason to speak), and `speak`. These are facts for the read to state (what failed, since when, who takes it, its state); a
plan's advice stays on the item (`ops_item_get`). Each read speaks for the reasons its list in the policy names (a light read `critical`, a full one `report`):
`new_critical` for an item that opened or became critical in the window and is still open and critical,
`owner_action_open` for an unshelved item that needs the owner, and the health and activity reasons; it stays silent
when the agent only did its routine work. An item whose condition recovered (waiting for Home to close it, of the
security class too, or kept on Home's pages while no valid policy lets Home close it) is in neither list and is reason
for neither, so the assistant does not ask the owner to act on a problem that went away by itself, nor names a critical
one that healed before the read. CI and infrastructure merges, approvals by the policy and
explanations are information, never a reason (a fix's merge or failure is: `fix_merged`, `fix_failed`), so the assistant
names them only when a read speaks for a reason. The tick and unread thresholds are the policy's too. Without a valid
policy a full read speaks for every reason and a light one only for `new_critical`, a stale tick is the digest's own
`tick_stale` threshold and an unread brief is not judged. The brief is the owner's own read through the assistant, so it
lists every item in full: items of the security class (by their rule's `security`, by the code's name where no rule
covers it: Access, credentials, tokens, permissions, auth gaps; without a valid policy every item) appear like any
other, with their signal code, marked `security` because only Home decides them, and their writes are in the activity
(the `security` counts a Home before 2026-12-12 filled are always 0). A failed round shows the agent's own failure code
beside `failed`. The brief carries no secret: no rule ids, leases or decision tokens. Its JSON stays within 16 KiB: the
caller's facts are kept only as codes, ids and numbers, and the oldest activity, then the oldest fix runs' work, then
the changes, then the oldest merges, then the least urgent items give way, counted.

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

`op-catalog-client.ts` runs them: `runOp(env, app, input, status, now)` and `getOpRun(env, app, runId, status)` over
the app's Ops binding, with `ops-client.ts`'s binding lookup, timeout, wire codec and error mapping. It decides
nothing about whether a run may start; that is its caller's (the guardrails of a later release). Before any call it
answers `not_offered` for an operation the registry does not declare for that app as a run (Home's 未上线),
`no_capability` when the app's last successful status lacks `op_catalog`, and `invalid_input` for an input the
contract refuses or the declaration contradicts: a target without a target kind or none for one, an until for an
operation that does not expire, none for one that does, one not after now or beyond its bound, a caller the app
refuses. So it sends no early end of a timed operation (an until at or before now, contracts/ops-v1 IMPLEMENTATION.md
§1) until an undo of Home's sends one. A future until earlier than the `effect_until` of that operation's latest
succeeded run shortens the pause in force, which is a loosening like an early end. The client cannot see the pause in
force, so the guardrails that call it refuse such a run (`pause_in_force`: any run of that operation still in effect
ends later), whether it comes through `/ops`, `/ops-owner` or an approval on Home, as they never shorten a shed in
force; only an explicit undo of Home's shortens or ends a pause. An answer must be the run asked for and is read with
the contract's consumer rules (a newer `state` is kept, free text where a code belongs is refused).
`getOpRun` keeps the app's `not_found` (ops.catalog.v1's own rejection, not an ops-v1 `ErrorCode`); every other
outcome is ops-client's closed codes. Only the operation queue calls the client, from the Alarm (§15), so a tick's
outbound calls are unchanged; the workerd suite also calls it over real service bindings through the harness's
`catalogClient` worker and shows a tick never does.

## 13. Ops policy

The ops agent's policy lives in the private submodule; Home reads only its compiled form (`worker/src/ops-policy.ts`),
so the public code holds none of its schedules, caps, thresholds or lists. The pull request gate of the private check
compiles the pinned private revision's policy and checks it with Home's own parser and registry, and with it the
private apps' split directories (§4.3) and error cards (`deploy/ops-policy.mjs`, bundled by Bazel; `OPS_POLICY_INVALID`,
`FIX_SPLITS_INVALID`, `PRIVATE_SIGNALS_INVALID`, `PRIVATE_CATALOG_INVALID` or `PRIVATE_CATALOG_TOO_LARGE`, nothing else
printed).

**Delivery.** When `main` moves the pin, [Settings](../../docs/ci-cd.md#settings) compiles the pinned commit's policy
and writes the text into the row `ops_policy` of Home's D1 table `settings` (`migrations/0001_settings.sql`,
`deploy/push-settings.ts`); no release follows. HomeState reads the row before its next serialized call, at most once
a minute (`worker/src/settings.ts`, on [@ziyixi/settings-kit](../../packages/settings-kit/README.md)), checks it with
the same parser and registry, and keeps the version it accepted in its own storage, which a backup leaves out. A row
that is missing, cannot be read or is refused changes nothing, also for an instance that starts then, so a policy that
needs a newer Home waits for that Home; until then Home's own item `dashboard`/`setting_refused` names the reason and
the commit. Another service's signal `setting_refused` opens the same item under that service, and Home asks its
`listSettings` for them, one service a tick (`worker/src/refused-settings.ts`). The workflow writes the rows
`fix_splits` (§4.3) and `private_signals` beside it from the same commit, which Home reads, keeps and reports alike; one
item names them all. `private_signals` holds the private apps' [cards](../../docs/service-catalog.md#signals)
(`worker/src/private-signals.ts`), which join the registry's own in HomeState and in the registry a page asks for. The
table holds nothing else and has no backup: the repository holds it, and the hourly run writes it again. A Home release
carries neither.

**Reading.** One compact JSON object with sorted keys (`ops`, `policy`, optional `prompts`, `reserved_apps`, `rules`, `sha256`, `status`, `version`), at
most 256 KiB (`OPS_POLICY_MAX_BYTES`), exactly as the generator serializes it (Python's `json.dumps`, sorted keys, compact separators): any
other spacing, key order, escape, duplicate key or number form is refused, and `sha256` must be the SHA-256 (WebCrypto)
of the rest. Every object is closed and every value has its format (ops-v1's `Code` and `Source`, `HH:MM`, an IANA
time zone, Home's `SPEAK_REASONS`, the plan types) and a generic bound; a default above read-only is refused. The
design's own limits and floors are the generator's to enforce, not Home's.

**Served instructions.** `prompts` holds the scheduled runs' instructions as the private prompts wrote them
(`ops_round`, `duet_full`, `duet_light`, each plain text of at most `PROMPT_MAX` code points with newlines, nothing
invisible). Home serves the round's in ReadOverview and each read's in ReadBrief (`instructions`, beside the bounded
brief), so a changed prompt reaches the runs with the policy; the scheduled tasks keep a short fixed prompt that names
only that field as instructions and everything else as data. A policy without `prompts` serves none.

**Cross-check.** The policy must agree with the registry, its private registration included: an operation the apps
declare (`REGISTRY.operations`, §12) has their tier, undo and timed bound, and `shed` is the guard (`set_guard`); an
operation no app declares yet must be marked `planned` (Home offers it only once one does); rules name registry
entries as apps and sources, but for Home's own sources (`dashboard`, `cloudflare`, `*`), which only Home's rules use;
every operation a rule, a plan, the owner's commands or the Home-only list names is a policy operation, of tier T1 for
a T1 rule and T2 for a proposal or a runtime plan. The reserved apps, the only private apps OpsReportApi takes a report
from (§16), are unique, named by no operation or rule, and neither a Home source, an app Home reaches over an Ops
binding nor Home itself. Any disagreement makes the policy invalid.

**Effective state.** Without a valid
policy (missing or refused) the agent mode is `off` and the owner's command switch at most `read_only`; the inbox
deletes nothing, records no attempt or expectation, and refuses a harmless verdict, a shelving and an approval
(`policy_unavailable`); and Home keeps its own critical item `dashboard`/`ops_policy_invalid` open (metric `missing`),
which reaches the owner as the brief's `new_critical` and recovers once a valid policy is read. A `draft` policy caps
the agent at `read_only`; the owner's tightening commands work as their switch allows; an approval is decided only on
Home's synthetic self-test item (`dashboard`/`ops_selftest`, §16; an app's signal of that code is not one), any other
is `policy_draft`.

**What it sets.** The inbox's retention of closed items and of audit rows, the attempt window, the shelving bound,
when a condition opens its item (`debounce`, optional: the ticks that must see it again after the first, the window
its sightings add up in, and other numbers for some codes of a source, `*`'s for the public registry's apps after
their own; §11; its sources are named like the rules') and, per harmless rule, how long its verdict holds. A harmless verdict must cite the rule that applies to the item, which
Home finds itself (`applicableRule`): the first of the item's signal's rules, its own source's before the any-app ones
(which cover the public registry's apps only: a private catalog's entry or a reserved app keeps its own rules, so its
items reach the owner unless the private policy names them),
whose conditions all hold on the item's metrics (a missing metric fails) and, when it names explaining items (only a
harmless rule may: Home refuses a policy where another does), one of them is open: an item of the same source
(`explained_by`) or of another one (`explained_by_others`), so one failure that two apps report is one item to handle;
that rule must be harmless, `rule_mismatch` otherwise. And the brief's stale-tick and unread thresholds, its speak lists, and the
security class of an item, which comes from its rules (any rule marked `security` makes it one) and falls back to the
code's name only where no rule covers it. The digest's `tick_stale` and the strip keep their public thresholds.

## 14. Guardrails

What the ops agent and the owner through the assistant may do is decided here, on the server (`worker/src/guardrails/`),
never by a prompt; the policy's values are §13's. Every write of `/ops` and `/ops-owner` on the inbox
goes through `gate.ts`, in one SQLite transaction with its audit row, a refused one included (one with malformed
arguments, a missing or non-object one among them, writes nothing). Nothing is taken from a call's arguments but bounded
ids and codes: the connection (`ops`, `ops_owner`, `home`) is the caller's binding's, the rule is the one Home finds,
the operation's object is the item's own, a plan's ids and fingerprints are Home's. `OpsAgentApi` (§16) and Home's pages
(§19) are their callers. HomeState projects the guardrails' own items in its digest, prunes their tables in its Alarm
(`conditions.ts`) and runs the runs they accept from it (§15). Home's self-test item is the only exception to the
switches below (§16).

**Round and lease.** `ops_checkin` starts a round only inside an `ops_round` window of the policy (local times in its
zone through Intl, so a daylight-saving change moves no slot; a window may reach into the next day), one holder at a
time, a slot at most twice. The lease's id and token are server-random, the token stored only as its SHA-256; it runs
out at the policy's lease maximum, and a round that did not end normally by then has failed (`expired`). Every other
`/ops` write carries the lease and needs the agent mode `allow_t1`; read-only takes only check-ins. A check-in outside
the windows is refused and audited (the brief counts it among the refused calls), and `readOverview` serves the round's
instructions only inside a window, so a late or repeated run ends without checking in. A second such check-in within a
day opens Home's critical item `ops_out_of_window` and lowers the agent mode to read-only when the policy's automatic
triggers name it. Agent missing counts the slots missed since the last normally ended round checked
in (before any, from the first round's own slot on; never before the agent mode's last change; nothing before any round)
and opens `agent_missing` at the policy's number, while the agent is not off. The newest round and the newest normally
ended one outlive the audit retention, so an agent gone longer than it stays missing.

**Fix runs.** They take no lease. `ops_fix_list` works only with the agent mode `allow_t1`, in a fix-run window or for a run Home woke (below): it hands
out the approved code changes not locked whose problem is still there (a security item's either way), with their files and the item's signal as Home last looked (`signal`: whether
it is still there, when Home last saw it, its evidence now, since the plan may describe a cause that is gone; the items
under `explain` carry it too), at most the day's merges left, each locked for the policy's
lock maximum with its own id and token: every handout of the day takes one, reported or not (a merge may land without
its report), but one that gave the item back to the owner, as do a merge reported that day by an earlier handout and an
earlier lock still out. An approval whose handouts twice ended without any report is void instead: the item returns to
the owner with its plan (`reports_missing` in the audit). `ops_fix_report` is taken with the lock of the item's last
handout, while it holds or after it ended while no newer one was taken, and while the item is still in the state it was
handed out in (`item_changed` otherwise; a new etag that only the signal's own numbers caused does not matter), whatever
the window or the mode: merged (its
commit recorded in the audit; the item waits for its verification), a CI failure (counted per approval across runs; the
policy's last one voids the approval and returns the item to the owner with the new diagnosis, or with the plan it had
when the report brings none Home takes, `plan_kept`, so the item is never handed out again under that approval) or
failed with a new plan. The same list also hands out, under `explain`, at most 8 items waiting for the owner (never Home's
self-test, an owner's question, a security item or one whose condition went away), each at most once a day and locked
the same way: Home may not approve their change itself (a guarded path, an owner-only rule, attempts used up), so the
run changes no code for them. Their lock takes none of the day's merges and only reports `explained` (work in progress
causes it, a project thread takes it, it went away, or it is intended): the item is set aside as harmless for its days,
and a condition still present then opens it again. An item the run cannot explain stays the owner's.

**Waking a fix run** (`guardrails/wake.ts`). An approved repair does not wait for the window: with `fix_run.wake_task` in
the private policy and the optional secret `REPAIR_WAKE_TOKEN` ([setup](setup.md)), Home starts the owner's scheduled
repair task itself, with one POST to the
[routine fire endpoint](https://platform.claude.com/docs/en/api/claude-code/routines-fire). Whatever left a repair
waiting (an escalation, the owner's approval, a run that gave one back) only arms the Alarm; the POST leaves from the
Alarm, in an invocation of its own. A wake is due while `ops_fix_list` would hand something out (`repairsWaiting`: mode
`allow_t1`, merges left today, an approved change whose problem is still there and that no lock holds) and no run holds
an approval, so one run works at a time and takes everything that waits. A run answers by calling `ops_fix_list`, which
a wake opens for four hours outside the window; the next wake keeps ten minutes from a run's last call. A wake nobody answers within fifteen
minutes is sent once more and then rests for two hours, at most six in the policy's cap day. The endpoint has no
idempotency key, so the `state` document `repair_wake` is written before the POST and a lost answer counts as sent; a
4xx answer (429 while the plan's quota is out) started nothing and does not count. A new task or token is tried once
with nothing waiting. The POST carries a fixed text, no item or app, and Home reads nothing of the answer but its
status. The audit records `wake` (with the refusal's code) and `wake_answered`. Lowering the agent mode, or a policy
without the task, stops the wakes. A restore drops the document: a restored Home judges anew.

**Suggestions.** A round may end with at most three suggestions (`ops_checkin` end, each at most 500 characters): what
it saw but may not change itself, such as a rule, the policy, a signal's evidence or its own instructions. Home keeps
the newest 24 in the `state` document `ops_suggestions` (`suggestions.ts`), shows a round the last week's in
`readOverview` so it repeats none, and hands each once, oldest first and at most 8 at a time, to the next fix run that
`ops_fix_list` answers, which passes them to the owner's Claude project. They are the agent's words: data for every
reader, marked `agent_authored`, counted in the audit and never written there or in a log. They change nothing a round
or a run may do.

**Rule.** `ops_run` runs the operation of the item's `t1_op` rule (in the rule's app, or Home's), on the item's own
object, with the rule's end within the operation's bound, records an attempt, the item's metrics then and the
operation's and the rule's expected signals as the run's, and the item waits for its verification; or submits the T2
proposal of its `t2_proposal` rule: the agent's text, with the rule's operation, target and end. A plan that names its
`t2_proposal` rule's operation is that rule's proposal whichever write carries it (an escalation or a fix run's new plan
too): within the rule's hours, its attempts and the round's cap, and recorded as one; its approval runs within the
rule's hours. A plan's runtime operations are those its rule names, an owner's question (`owner_question`) is diagnosed
and planned only, and its runtime operations are approved only on Home. An operation the policy does not list is outside
the catalog (`op_unknown`, a T3 request), and a Home-only one the rule that applies does not name (of any app) is a
request only Home may make (`home_only`): either lowers the agent mode when the policy's triggers name such a request.
One it lists as planned, or the registry does not declare, is `not_available`.

**Counts.** Automatic attempts per item and rule within the policy's attempt window, across a close and a reopen;
operations per round, per app and day, T1 runs per day and the agent's runs of each operation per day, a whitelisted
command's runs counting towards the app's and the T1 caps too; the owner's `/ops-owner` writes per day, in total and
in three classes (approving a T2, approving a code change, closing or shelving), lowering a switch counting towards
none. The day is the policy's cap day, UTC or local. A cap used up refuses, opens Home's critical
`ops_cap_exhausted` and lowers the switch concerned when the policy's triggers name it. Re-running an operation on an
object the owner reversed within the policy's opposite-operation hours is `opposite_op`.

**Approval.** Each option's fingerprint is the SHA-256 of its id, version, type, operation, target, parameters and files
(in any order) and of the item's condition signature, so other files void an approval too. `/ops-owner`'s item read
hands out a one-time token bound to the item's version, stored hashed, expiring with the policy; an approval names the
option's id and fingerprint and spends the token, used or not. Home computes the fingerprint again, waits until the
round that wrote the plan is past its lease maximum, however early it ended, while no round holds the lease (a fix run's
plan: until the end its lock was taken with), `proposal_open`, checks the option against the rule that applies now, and
records the approved operation's run; the approval, the run and its audit carry that rule. Home cannot tell sessions
apart: the wait only keeps one session that holds both connections from proposing and approving at once, never one that
outlasts the lease, so keeping `/ops` out of the owner's own account stays the real separation. Through `/ops-owner` a
Home-only operation, an owner's question's operation, a code change one of whose files an entry of the policy's guarded
paths covers (`**` any number of segments, `*` any characters within one, a match covering what is under it; a scope
entry names a file, and one naming a directory on the way to an entry's fixed start, its segments before the first `**`,
counts as touching it) answer only Home's path (`home_only`, with `/#/items`) and lower the command switch when the
policy's triggers name such a request; every decision on a security item (approval, rejection, shelving, closing, done)
answers Home's path too (`security_home_only`), but keeps the switch: the owner's view shows such an item in full, its
etag included, so a decision on it is the owner asking in the wrong place, never a request brought from elsewhere; on Home an approval takes the owner's passkey instead of a
token (§19). Closing a critical item
through `/ops-owner` needs its condition gone. Every `/ops-owner` write carries a request id: the same id answers its
first result again, another request with it is `request_conflict`. The caps count the ids Home keeps (at most 1,024): at
that bound a refusal's goes first, then a write no cap counts, a counted one last, so neither refusals nor lowered
switches push a counted write out of the count.

**Commands.** `ops_command` takes only tightening: a switch down (also while the command switch is read-only; a switch
already stored at that value keeps when, how and why it last changed, as it does for a repeated trigger; without a valid
policy a switch with no stored value is stored only at `off`, never above the default of a policy that comes back), one
of the policy's whitelisted operations until an absolute time capped at the lower of the operation's bound and the
policy's pause cap, the undo of a change made through a connection (one made on Home is undone there; only a shed has an
undo the queue can run so far, any other is `not_yet_available`), and an owner's question with the owner's words as a
relayed note; `usage_window` is the tightening of Home's operation of that name, with its hours or end (§20). Nothing raises a switch through a connection: up is Home's, with the
owner's passkey (§19). A command's run has no item for its signals to hang under, so its operation's expected
signals are not recorded: a shed's `dashboard` `guard_shed` opens or refreshes Home's own item, as an owner's shed set
on Home does.

**Brief's facts.** The changes in effect (timed runs not yet ended, by the app's own end once it gave one, and those
that stay until someone puts them back, neither failed, refused, undone nor lost before they were sent; switches lowered
through a connection or by Home's triggers) with their end and undo, the last round's result, whether one runs, whether
the agent acts (`allow_t1`) and whether it is missing; no cap's, window's or lease's value. A manual run is a change to
put back only when its declaration names the status mode that shows it (`effect_mode`: Mailsort's `mode_off`,
`sorting_off`). Each status Home reads settles it: one taken after the run ended whose mode is false marks the run
undone, whether another operation or the owner in the app put it back, so it leaves Home's list and the brief at the
app's next read; switched off again there, it is the owner's own change. Any other manual run (`mode_live`,
`restore_trash`, `switch_quota_plan`) leaves nothing to put back and is never listed.

**The agent's view and the verification.** `/ops`'s ops_item_get lists the item's newest runs (four) with how the queue
left them and their verdict (`guardrails/verify.ts`): a verification waits for the run to end and for Home to read the
item's condition again after it, a tick since and, for an app's item, that app's status too (operations run from the
Alarm, and an item's condition changes only with Home's next read): a successful read, or any read for a condition Home
judges from the read itself (an app never read, unreachable or stale), so an app that stays unreachable after its run
fails the verification instead of holding it. `cleared` passes when the condition is gone,
`decreased` too when its metric fell below the item's metric when the run was accepted; a run that failed, was refused
or lost is `run_failed`. Until then `verified` and `verify_failed` are refused (`verify_pending`).

## 15. Operation queue

The runs and undos the guardrails accept wait `queued` in the ledger; `worker/src/op-queue.ts` runs them from HomeState's
Alarm, never from the tick. An app's operation is an ops.catalog.v1 run (§12): `runOp` with Home's run id (`op-` and a
UUID, ops.catalog.v1's `OpRunId`), then `getOpRun` on later Alarms, a minute after the first call and each time twice
as long, at most 30 minutes apart and 24 calls in all, until the app's run ends. The row is written `sent` before the
call leaves, so a lost answer (a timeout, an unreachable app, an unreadable answer) is read on the next Alarm and sent
again, with the same run id and input, only when the app answers that it has no such run (at most three sends; the
apps' runs are idempotent per run id); a run the app held and no longer knows is `lost`. `RunOpInput.via` is the
connection's (`agent`, `owner_mcp`, `owner_home`), its `reason` a closed code (`agent_rule`, `owner_approval`,
`owner_command`, `owner_undo`), never a rule's id.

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
time), and an undo of an operation without one (`undo_not_offered`; the guardrails already answer it so). An agent's run
that has not reached its app yet, a send again included, is refused too while the agent may not act (its mode in effect
below `allow_t1`, under a draft or invalid policy too: `agent_off`, `agent_read_only`) or the policy no longer offers
its operation (`op_unknown`, `not_available`): stopping the agent stops its runs accepted and not sent yet, while the
owner's runs and undos go on. An app's refusal or failure ends a run with the app's code; a code outside ops-v1's
`Code` is kept as `unknown_code`.

Each ended run writes one audit row (`run_result`, by the run's own connection, lease or request id and rule; `ok` or
the code), its counters and its times in the ledger, and moves its expected signals on the item to its end: the end of
its effect as the app reports it, an hour after an untimed or a failed one, none for one that never started. An undo
that was refused or failed leaves its change in effect.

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

`OpsAgentApi` (`worker/src/ops-agent.ts`) is how the ops agent and the owner through the assistant reach the guardrails:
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
and, for what only Home takes, Home's relative path. The agent's item event names the field that does not fit its kind
(`reason_missing`, `reason_not_allowed`, `plan_missing`, `plan_not_allowed`), and a plan whose runtime options carry
parameters their operation does not take, or hours past the rule's bound, is `plan_out_of_bounds`. Nothing calls it until Personal MCP's ops tools bind it.

| Role | Methods (the MCP tools) |
| --- | --- |
| `agent` | `checkin` (ops_checkin), `readOverview` (ops_overview), `readItems` (ops_items_list), `readItem` (ops_item_get), `runItemOp` (ops_run), `writeItem` (ops_item_update), `readFixes` and `reportFix` (ops_fix_list, ops_fix_report), `resetSelftest` (ops_selftest) |
| `owner` | `readBrief` (ops_brief), `readItem` (ops_item_get), `decide` (ops_decide), `command` (ops_command), `resetSelftest` (ops_selftest) |

`readItem` answers each connection its own view: the agent the item with its evidence, the rule that applies, the
attempts it leaves, its newest runs, the owner's note and `fix_scope`, what a code change may name and Home still
approve itself (§4.3); the owner the plan (conclusion, cause, options), the options
it may approve and, while the command switch allows an approval, a fresh decision token, and beside them `detail`, the
item as the agent reads it (evidence, times, attempts, the rule that applies, the newest runs): every item in full, a
security item too, which takes no token and each of whose options is `home_only`. `readItems` lists a page of at most 50 items by number (every open one or those of one state,
of one app); `readOverview` the open items by state, the agent mode in effect and the headline. A decision, a command
and an agent's event take exactly their kind's fields; a fix plan's texts are marked `agent_authored` by Home. The fix
runs' tools answer only inside a fix-run window or for a run Home woke (§14).

**Brief.** `readBrief` builds §11's brief and records only its own read times (the last read, and the last full one):
its window starts at the asked `since`, or at the previous full read (at most a week back). Its health is the last round
(`ok`, `expired` or `failed`: the code the agent ended it with stays on Home), whether one is under way, the agent only
as `normal` or `stopped`, Home's last tick, the brief's previous read and the connections due for renewal (those the
policy dates whose grant nears its end, `worker/src/connection-renewal.ts`, which also raises Home's own
`connection_renewal` warning). Its headline names the usage line that runs out first (§20; not connected before a tick computed a
forecast that day), counts the open items whose backup is
stale as the overdue backups, and lists the reserved apps' reported numbers (none, and named not connected, before a
report). It says nothing of when the next round is, how much of a cap is left, which rule applies or when a grant ends.

**Self-test item.** `resetSelftest` creates Home's one synthetic item, `dashboard`/`ops_selftest`
(`worker/src/guardrails/selftest.ts`), or resets it to `new` with a new etag, its runs gone from the ledger and its lock
released, for one scenario: a T1 run, a T2 proposal, a harmless verdict or a plan for the owner, each covered by a
synthetic rule only its metric (`selftest_case`) selects. The agent's reset is a write of its round, under the round's
lease; the owner's carries a request id like every `/ops-owner` write (a replay answers its first result) and counts
towards no cap. A fix run never takes its approved code change. Its operations (Home's `selftest_run`, T1, and
`selftest_change`, T2) do nothing: the queue ends their runs `succeeded` at the next Alarm without a call, and they
count towards none of the policy's caps (only the T1 one's own day bounds them) and never lower a switch. Its condition,
in no digest, recovers at Home's next tick, after which a run's verification passes. So the connections' tests reach
every write path while the policy is a draft and the agent read-only: the agent's writes on it pass at the agent mode
`read_only` and the owner's at the command switch `read_only` (neither at `off`), and a draft's approval is decided only
on it; nothing else is writable then. It is never pruned or evicted, and the overview, the list and the brief leave it
out of every count and list; the brief names it apart (`selftest`). The synthetic rules and operations join the loaded
policy and the guardrails' registry in memory only, so the compiled policy and its hash are unchanged.

**Reports.** `OpsReportApi` (`worker/src/ops-report.ts`) takes a private app's report, so that Home binds no private
Worker and no public configuration names one: that app's own private configuration binds it with the props `app`, a name
the policy reserves (`reserved_apps`, §13); another name, or none, is `connection_not_allowed`, and CI holds that no
configuration here binds it and that a private Worker binds it at most once, with its own Worker name. A report is codes
and numbers only (tasks by state, quality findings by check, the backup's age, the headline's numbers), stored whole in
HomeState's `state` (`report:<app>`, in its backup) and shown in the brief's headline; the answer lists the operations
waiting for the app, none while the policy offers a reserved app none. Nothing calls it yet.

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
  | `approve`: approving an item's plan option on Home | `item`, `plan_id`, `fingerprint` |
  | `home_op`: running a Home-only operation of an item's plan option | `item`, `plan_id`, `fingerprint` |
  | `switch`: setting a switch to a value | `setting`, `value` |
  | `clear_incident`: clearing one of the guardrails' incidents | `incident` |
  | `remove_passkey`: removing a passkey | `passkey` |
  | `register_passkey`: registering another passkey | none |
  | `quota_plan`: switching the active quota plan (§19) | `value`, the plan |
  | `guard_clear`: clearing an app's shed (OverrideGuard, level `normal`) | `app` |
  | `undo`: undoing a change in effect on Home | `change`, its run id |
  | `decide`: closing or shelving an item of the security class, or a critical one whose condition is present | `item`, `decision` (`close` or `shelve`) |

  StartPasskeyAssertion issues a challenge only for a purpose its action can take now: HomeState asks the guardrails
  (an option the owner may approve with that purpose, a switch going up with no incident holding it, an open incident,
  an undoable change in effect, an item whose close or shelve takes a proof) and the guard (an app whose status was seen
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
  last 24 hours (GetOpsInbox's `passkey_activity`, at most 20, newest first); the assistant's brief carries the same
  rows among its activity, and an item's record shows the proofs made for it.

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
- **事项** (`#/items`), its first screen: the agent's health as facts (the assistant's last read of the brief, the last
  round, the agent mode, the policy when it is not approved) and, only while there are any, the guardrails' open
  incidents with their clearing; the way an item takes, as steps with how many stand at each (a dash while the inbox is
  not read; at 等你决定 what is left to decide, and apart from it how many Home closes by itself;
  `#/items/state/<state>` lists one step's; what is shelved or harmless is not on the way and has its filter beside the
  list only while there is any); and the items of two weeks on one time axis, a lane an app by group, a band from an
  item's opening to its end or to now, the agent's writes as dots on a lane of their own. The page reads the ended ones on
  until one ended before those days, and draws nothing before it has them all; shelved ones are not drawn. A band or a
  dot leads to the item.
- **事项**, its list: dense lines, the open ones or one state's, every app's or one group's (`#/items/group/<domain>`,
  with or without a state after it; the account's and Home's own items are the platform's), 50 a page by number, the
  closed and the harmless ones by when they ended, the last one first. Those that wait for the owner come first under
  等你决定, then the others under the day they opened. An item whose condition recovered is not among those that wait
  (§11, `awaitsClose`: Home closes it) and says 条件已恢复. Each line is a link to the item in
  full at `#/items/M-17`: its evidence (codes, metrics, times and ids as Home observed them, by their names), the plan
  (conclusion, root cause, consequence, marked once as the agent's, and each option with its operation or the files a
  code change may touch), its newest runs with their verification, its newest audit rows, and the decisions open now.
- **事项**, 明细, one part at a time: 开关 (the two switches, and above them the changes in effect: an operation's, each with
  its end or 「直到你恢复」 and an undo where Home can run one, a shed so far, with a passkey proof for that change, purpose
  `undo`; and a switch that the assistant or Home's own triggers lowered, until the owner raises it, as the assistant's
  brief lists it); what the agent did lately, by day; 提醒, Home's own reminders; and what the owner's passkeys did lately
  (§18), only while there is any, linked to the passkeys.
- **提醒** (the strip) still answers without the inbox (§11) and is the part shown first while a reminder is open. While the inbox
  has something for the owner, its quiet line says 「有 N 件需要你处理」 instead of 全部正常 (critical with an incident or a
  critical item among them) and links to those items; beside reminders it names the same count, which every page shows
  beside 事项 in the suite's bar and beside the tab that holds it.
  The count is the incidents and the items that need the owner, less those that only wait for Home to close them,
  which neither count nor make it critical. Each says what the error costs the owner and who repairs it,
  from its card (`lib/signals.ts`); a code without a card gets no sentence.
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
  website sync, the first two also when the record cannot be read; every other operation runs through an item's fix
  plan); 信号 (its signals with their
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
- **Decisions.** Approve an option, reject the plan, shelve until a day within the policy's bound (from the browser's
  local midnight of that day), close with `not_needed` or `fixed_elsewhere`, or say it is done; the security class's
  items too (the assistant shows them in full, but decides none).
  An approval takes a passkey proof for exactly that option: purpose `approve`, or `home_op` for what only Home takes.
  So does closing or shelving an item of the security class, or a critical one whose condition is present (`decide`,
  for exactly that item and decision). The guardrails spend it last, after every other check and a dry run of the
  inbox's own decision, so a stale page or a draft policy leaves it unspent. How it ended stays under 你的决定; after a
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
  that switch and value, and not while an incident that lowered it is open (`incident_open`). The value in effect stays
  within what the policy's state allows; the page says when it caps the value stored.
- **Incidents** (an `/ops` call outside its windows, a cap used up, the agent's or the owner's) stay until the owner
  clears one with a passkey proof (`clear_incident`); its item recovers at Home's next tick.
- **Passkeys**, on Home's own page (应用 › 个人控制台). The registered ones by label and time (no authenticator model),
  each removable with a proof for its removal, the only one never (the panel suggests registering a second, such as a
  security key); this device's registration only while the deployment's window is open, proved first by a registered
  passkey once there is one (unless the recovery is on, which the panel warns of), and otherwise one sentence on
  opening it (the variables are in setup).

Every page states the purpose before a ceremony (the authenticator's own prompt does not), and a refusal is its closed
code as a sentence: OPS_REFUSED for the guardrails' (`item_changed`, `plan_changed`, `proposal_open`, ...),
PASSKEY_REQUIRED for a proof's (`passkey_required`, `proof_used`, `purpose_mismatch`, ...), PASSKEY_PRECONDITION for an
action a proof cannot be asked for now (`last_passkey`, `purpose_closed`), with the code in ErrorInfo's metadata. Text an agent wrote or the owner's relayed words are shown as plain text, bounded as the inbox stored them
and marked as whose they are; operations are named by their app's title (app.toml). The inbox (GetOpsInbox: at most 20
items that need the owner with a count of the rest, 12 activity rows, 20 changes) is read once on any tab for the
strip's line, every five minutes while 事项 is shown (and again on coming back to it once it is a minute old), an
app's record (GetAppRecord: at most 16 operations with their 3 latest runs each, and 20 items with a count of the rest)
while its page is, every five minutes like the views. GetAppRecord reads the app's rows of the operation ledger once
(no index by app: the policy's audit retention bounds them) and its items through their (app, code, object) key; an
entry the registry does not have is NOT_FOUND. `/ops-owner`'s answers for what only Home takes point here
(`/#/items`). `test/ops-home.test.ts` checks the answers on HomeState's schema; `test/runtime/ops-home.test.ts` runs an
approval and an incident's clearing with a synthetic authenticator's proofs (none, another purpose's and a replayed one
refused), the switches (one held down by the incident until it is cleared), the refusals, an app's record and the CSRF
checks through the real Worker.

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
digest's `cloudflare` `<line>_anomaly` (warning; `used`, `baseline`, `ratio`) for the day after, so the inbox opens an
item per line; the private rules decide what the agent does with it.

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
ends by itself within 72 hours, no target) registers one for the agent, under a rule of an item's, or for the
assistant's `ops_command` (`tighten` of it, or the `usage_window` kind with its hours or end, capped the same way): to
the run's end, for the line the run's item is about (a `cloudflare` item `<line>_...`) or every line, without an amount;
from the run's start, or, run from a line's anomaly item, from the start of the UTC day that item is about, so the
window explains it and the item clears. No other usage item clears by a window: an exhaustion item only counts the open
ones, and a `_high` or `_projected_high` item reads the allowance itself. EndUsageWindow ends an open one now, its extra
cut to the part it lasted, or removes one still to come; one an operation registered is then no longer a change in
effect. It has no undo of its own: its line in Home's changes in effect links to 用量, and `ops_command`'s undo of it
answers `not_yet_available` (§14). A window changes only what Home reports: the days it overlaps open no anomaly item
and the forecast counts its extra. It starts, stops or cancels nothing, and the guard's shed (§5.3) keeps its own rule;
an exhaustion item carries how many windows are open, so the rules can keep the agent to reporting while one lasts.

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
what the models cost this month and where the month will end, the Cloudflare allowances that lead, the releases of the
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
  lie within them. Half hours before the ticks recorded anything are filled from the inbox: a warning's or a critical
  item's from its opening to its last sight, every other one as ok. An entry's last twelve episodes come from the same items.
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
- **The month's model cost**: Model Router's own estimate per provider, from its status.

`test/system-overview.test.ts` checks the folding, `test/private-catalog.test.ts` the private part's bounds and
`test/runtime/digest.test.ts` the answer from HomeState's stored days.

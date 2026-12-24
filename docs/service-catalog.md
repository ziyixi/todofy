# Service catalog

Each application owns one public [`app.toml`](../dashboard/app.toml). The catalog is a small build-time
index of those files, not a runtime service or a second infrastructure controller.

| Source | Owns |
| --- | --- |
| `<app>/app.toml` | Application identity, its [domain](#domains), Cloudflare or VPS target, Home labels and ordering, probe paths, Access paths and session duration, the runtime operations its Ops entrypoint offers Home ([Operations](#operations)), its scheduled [jobs](#jobs), [every error it can report](#signals), whom it calls, its [plugins](service-plugins.md), how a VPS service [runs](service-kit.md#releasing-to-the-vps), and its cross-cutting platform capabilities ([Platform capabilities](#platform-capabilities)) |
| The application's committed `wrangler.toml` | Worker name, Custom Domains, resources, bindings, ordinary configuration |
| `infra/*.tf` outside the marked catalog regions | Resource identities, policy attachment, `prevent_destroy`, storage existence, outputs, encrypted state and provider configuration |
| GitHub's production environment and application deploy wrappers | Secret values and operational switches |
| VPS image release tooling | Each VPS service's independently tested image, source SHA and immutable digest; the catalog records only the image repository |

The catalog contains no email address, account or resource ID, IP address, credential, private endpoint,
operational switch or production state. It never reads `.env`, private configuration, credentials or an
OpenTofu state file, and it makes no network request. Wrangler and OpenTofu keep their existing ownership
boundaries; adding metadata does not deploy an application or create a resource.

## Validate and regenerate

The catalog/configuration checks run through Bazel:

```sh
bazel test //tools/service-catalog:check //.github/scripts:generated_config_test
```

Regeneration remains an explicit source update; it performs no provider call or deployment.
`python3 tools/service-catalog/completeness.py` prints every missing or unbacked platform capability (it is what
`//tools/service-catalog:completeness_test` asserts empty).

After reviewing a metadata change, regenerate with:

```sh
python3 tools/service-catalog/catalog.py
python3 tools/service-catalog/rebuild_order.py --write
git diff
python3 tools/service-catalog/catalog.py --check
```

`rebuild_order.py --write` rewrites the [rebuild plan](rebuild.md#rebuild-plan) between `<!-- BEGIN rebuild-plan -->`
and `<!-- END rebuild-plan -->`: the deploy order from the bindings and one row per app from its `[platform]` block.
`//tools/service-catalog:completeness_test` fails while that region is stale.

Generation replaces only the explicit `BEGIN/END service-catalog` regions, and writes whole the manifests of each VPS
service with `[deployment]` (`platform/k3s/<app>/`, `platform/flux/releases/<app>.yaml`). It fails if a boundary is
missing or ambiguous. Commit the manifests and everything generated together. `--check` writes
nothing and fails when any output is stale. Production code imports the generated TypeScript
literals, never Python tooling or another application's package.

The committed manifests are the inventory of Cloudflare and VPS applications; `--check` prints its
derived application/Worker counts. Tests compare generated Home entries, Worker roles and Access
destinations with those manifests and retain independent infrastructure/host guards. These checks
prove source consistency, not live Cloudflare resources or a deployed VPS.

## Manifest shape

This abbreviated example shows the fields used by an owner application. Hostnames are derived from
the selected Worker's Custom Domain; only paths belong in the manifest.

```toml
version = 1
id = "example"                 # matches the enclosing app directory
domain = "work"                # work, mail, info, money or platform
target = "cloudflare"

[[workers]]
config = "example/wrangler.toml"
entry = "example"              # an entry owned by this application
role = "Pages and owner API"
position = 11                  # unique order in the complete Worker list

[[entries]]
id = "example"
name = "Example"
description = "A short public description"
group = "apps"                 # apps, sites, services or hidden
icon = "mail"
accent = "blue"
worker = "example"             # must match the committed config's name
url_path = "/"
access = true
order = 7                      # existing order within a Home group
position = 12                  # unique order in the complete entry list
[entries.status]
type = "ops_v1"                # Home asks its Ops entrypoint; `none` has a `reason` (table below) and no cards

[[signals]]                    # one card for each error it can report (section Signals)
code = "sync_failed"
name = "同步失败"
loss = "later"
loss_text = "新条目晚一天才出现"
repair = "claude"
test = "example/faults/service.fault.test.ts"

[[access]]
key = "example"                # existing owner Access application identity
kind = "owner"
worker = "example"
name = "Example"
paths = [""]                   # host itself; "/_/*" is a path scope
session = "24h"                # 6h, 24h or 168h
```

An owner application may also gate paths on the data-plane tunnel host (`vps.platform_services_host` in
`config/cloud.toml`, or `vps.platform_runtime_host` where that is absent) with `runtime_paths = ["/api/<app>/v1/*"]`:
the app's read path into its VPS service, which the data-plane tunnel routes to the in-cluster Service with the same
application's audience (`infra/platform.tf`). Only paths under `/api/`, never the
whole host, which the platform's machine application owns. The Newsletter console is the one user.

A Worker with an owner application may serve further connections, each a whole-host application of its own with its
own audience, on another of its `hosts` (Personal MCP's two operations connections are the only ones):

```toml
[[access]]
key = "example-ops"            # <worker>-<name>, the access_aud key
kind = "connection"
worker = "example"
name = "Example operations"
host = "example-ops"           # one of the Worker's hosts other than its first
session = "24h"
```

The Worker's `[vars]` name the connection by its name: `OPS_HOST` (generated from `host`) and `OPS_ACCESS_AUDIENCE`
(the recorded audience of `example-ops`, empty until the exporter records it, and the only audience the Worker accepts
on that host). A connection has no `paths`; the catalog refuses a `*_ACCESS_AUDIENCE` var without its connection, a
connection without both vars, and a host shared with another connection. Only the Workers in the catalog's
`CONNECTION_WORKERS` have connections, because `infra/access.tf` renders them into that Worker's own map.

An application's Workers release together under its ID. The release tools
([`deployments.py`](../tools/cloud-release/deployments.py)) read these units, and their Wrangler configs, from the
manifests instead of keeping their own list.

All fields are checked by [`catalog.py`](../tools/service-catalog/catalog.py); unknown fields fail at
every level. There is no free-form configuration blob. Worker paths must be ordinary, non-symlinked
files inside their owning application, with basename `wrangler.toml`. Test and development configs
are excluded; every production `wrangler.toml` must appear exactly once. The same Worker cannot be
declared by two applications. Config paths through private, hidden, dependency or build directories
are refused.

The host uses `vars.PUBLIC_HOST` when declared and otherwise the first Custom Domain route. A declared
`PUBLIC_HOST` must itself be a Custom Domain route. This preserves the website's `www` primary link and
Todofy's owner-facing route without duplicating them here. URL and probe paths cannot contain query
strings, fragments, encoded traversal or an external host.

Each entry has one status kind:

| Kind | Fields and meaning |
| --- | --- |
| `ops_v1` | `binding`, `guard`; Home's binding to the same Worker's `Ops` entrypoint is generated from it (`dashboard/wrangler.toml` region `ops-bindings`, and Home's `OpsApp` type, `dashboard/worker/src/api-types.ts` region `ops-apps`). A VPS app's status comes from Fleet (`provider = "fleet"`, no guard, the entry id is the app id): Home binds Fleet's one `VpsOps` entrypoint with `props = { app = "<id>" }`, and Fleet's list of such apps is generated too (`fleet/worker/src/status-apps.ts` region `fleet-status-apps`), so a new VPS app needs no code in Fleet or Home. Optional `[entries.status.probe]` with `public_http`'s fields but `enabled`: a probe of the app's own Worker beside its Ops answer; the tile shows the worse of the two. |
| `public_http` | `path`, nonempty 2xx `expect`, boolean `enabled`; optional `content_type`, `outside_access`, `error_rate`; Home also reads `body = "ops_v1"` (the answer is the app's `OpsStatus`), which only the private catalogue uses today ([setup](../dashboard/docs/setup.md)) |
| `analytics` | `max_idle_hours`, an integer from 1 to 168; existing traffic-based activity signal |
| `self` | Home's own status |
| `none` | No direct Home status method for this entry; it must not imply health. Always declared: `reason` and a Chinese one-line `note` of at most 40 characters. `binding_pending`: the app answers its own `Ops` entrypoint and a later Home release binds it (the only `none` that may declare operations; Home reaches them once bound); `via_fleet`: a VPS application whose state Fleet's status shows |

A status `none` without a reason and note fails the catalog and Home's registry check, which also accepts
`resource_only` for its hand-kept entry that only names a resource. The reason and note are declared in code only:
GetRegistry serves only the status type, so Home's pages still show a bare 未接入监控 for these entries, as they do for
a `public_http` entry with `enabled = false`, which needs no reason. Self-hosted hosts and home devices have no entry
in this public catalog, monitored or not: they belong in Home's private catalogue
([setup](../dashboard/docs/setup.md)), whose entries are `public_http` or `link_only` today.

Optional `tile_metric` is `counter` plus a counter `name`, `latency`, or `last_active`. Two probes remain: the website's `build-info.json`, and the links app's `robots.txt` beside its
`ops_v1` answer (`LINKS`, its daily backup's age and failures), so a broken Custom Domain or route still shows on its
tile with the Worker's error rate and the probe's latency.

Newsletter uses `target = "vps"`, its image repository and no `workers` or `access`. Its Home entry (「Newsletter 引擎」)
uses `ops_v1` through the exact Fleet provider/binding above, with `guard = false`. This reports the latest
bounded Newsletter business snapshot without Home reaching the VPS or storing a second business ledger. Its owner pages
are a separate Cloudflare app, the Newsletter console (`newsletter-console`, an `apps` tile with `ops_v1` through
`NEWSLETTER_CONSOLE`, `guard = false`: its `Ops` entrypoint reports the console's own availability), which reads the
engine's own records; Home's engine row opens it.
Platform is a separate VPS image application with a hidden `platform-runtime` entry and `status.type = "none"`
(`via_fleet`); Fleet displays the shared runtime node/workload/release status. Both image fields identify repositories,
never mutable deployment tags. Release targets, heartbeat transport and Kubernetes manifests belong to
their [architecture/contracts](architecture.md), not to the catalog. Codex gateway is a separate VPS image
with a Home service entry; Fleet projects its process/release evidence through `VpsOps` without
calling inference. Login, quota and actual model results remain the caller's responsibility.

Hostname and image-owner validation use the public profile in [`config/cloud.toml`](../config/cloud.toml).
Personal settings and resource identities still do not belong in manifests. A provider field is not a
general cross-application escape hatch: the schema allows only Fleet's, for a VPS app's own entry.

## Domains

The owner manages the apps as five groups, each named for one thing it does for them. An app's `domain` says which; it
is required, in the private applications' `app.toml` too, and an app without one fails the catalog.

<!-- BEGIN service-catalog domain-table -->
| `domain` | Group | Public apps |
| --- | --- | --- |
| `work` | 做事 | `flows`, `tasks` |
| `mail` | 邮件 | `mail-hero`, `mailsort`, `todofy` |
| `info` | 信息 | `books`, `books-convert`, `newsletter`, `newsletter-console`, `piano`, `recall`, `watch` |
| `money` | 钱 | `money` |
| `platform` | 平台 | `api`, `codex-gateway`, `dashboard`, `fleet`, `kv-store`, `links`, `memory`, `model-router`, `personal-mcp`, `platform`, `storage`, `traces`, `ui`, `website`, `website-relay` |
<!-- END service-catalog domain-table -->

The owner's pages show the apps by these groups, in this order: the app switcher (the order of its rows), and in
Home 应用, the fourteen days on 总览, 事项's filter and 用量's requests. Their names and order are written into both from
`DOMAINS` in `catalog.py` (region `domains` of [`apps.ts`](../packages/ui-shell/src/apps.ts) and
[`registry.ts`](../dashboard/worker/src/registry.ts)), so a page takes an app's group from its `app.toml` alone.

A domain says how apps depend on one another, not where they live: hosts, directories, data and releases stay each
app's own. [`domains.py`](../tools/service-catalog/domains.py) reads what every app reaches at run time (Worker service
bindings, shared Cloudflare resources, k3s volume claims, the HTTP calls its `[[dependencies]]` declare, in-cluster
addresses, imported proto contracts) and holds three rules between two domains (rule ISOLATION):

1. No app reads another domain's storage: no shared D1, KV, R2, queue or Durable Object, and no mount of another
   app's volume.
2. The platform domain does not depend on a business domain. It may call one only through a contract the platform
   owns or every app shares, as Home reads every app through `ops.v1`. Personal MCP, for the owner's assistant, and
   [程序入口](../api/README.md), for programs, are the exceptions (`FRONT_DOORS`): calling every app is their job, and
   they do so only through the apps' proto services.
3. Everything one app offers another is a proto service: each entrypoint class names its service in `INTERFACES`, and
   each HTTP call to another domain names its `service` in `[[dependencies]]`.

`python3 tools/service-catalog/domains.py` prints each new finding and `--edges` every call between two domains;
`.github/scripts/test_app_domains.py` runs it in the repository audits, and the private check runs it over the private
applications with the public ones (`--private private`, codes only). What broke the rules when they were written is
frozen in [`domain_baseline.json`](../tools/service-catalog/domain_baseline.json), which only shrinks: after fixing an
entry, `python3 tools/service-catalog/domains.py --write-baseline` drops it, and nothing adds one. The entries today:

| Entry | Why it breaks a rule | What removes it |
| --- | --- | --- |
| `platform -> newsletter (volume newsletter-data)` | The platform's backup job opens Newsletter's database | Newsletter writes its own backup, as the KV store's own job does |
| `platform -> newsletter (http newsletter)` | The status API and the observer read Newsletter's own monitoring routes | Newsletter answers a contract the platform owns (`ops.v1`) |
| `newsletter -> todofy (http todofy)` | The engine reaches the reports and the owner's notes on paths other systems use too, with JSON of their own (`no_proto`) | Todofy's machine routes become a proto service |
| `storage BackupObjects`, `dashboard ShellApps`, `personal-mcp NewsletterBridge`, `personal-mcp PrivateActionBridge` | An entrypoint with a TypeScript signature only | A proto service for it |

An app that reaches another over HTTP declares it ([service framework](service-kit.md)); a call in no `[[dependencies]]`
is one these checks cannot see.

## Operations

`[[operations]]` declares what Home may ask an application's Ops entrypoint to do at runtime: the operation
catalog the operations automation decides by. Each operation is the application's own code acting on its own state;
the manifest declares it, the code implements it, and a test holds the two equal. Home never offers one that is not
declared here.

```toml
operations_test = "example/worker/test/ops.test.ts"   # the test that compares the declarations with the code

[[operations]]
id = "sync_now"                # ops.catalog.v1 `Code`, unique within the application
title = "立即同步"              # Chinese, at most 16 characters
description = "立即同步一次……"   # Chinese, one line, at most 160 characters
method = "run_op"              # run_op: ops.catalog.v1 runOp; set_guard: ops-v1 setGuard (the guard's shed); home: Home's own
tier = "T1"                    # T1 or T2
undo = "idempotent"            # idempotent, expires (with until_max_hours) or manual
per_utc_day = 1                # optional: the application's own limit of runs per UTC day
cost = { source_requests = 0, model_microusd = 0 }
expected_signals = [{ source = "example", code = "sync_active" }]
```

| Field | Meaning |
| --- | --- |
| `id` | The operation id Home sends (`RunOpInput.op`) |
| `title`, `description` | The same text for people and agents, written with the code that implements it and never by an agent: what the operation does, what it pauses and what it refuses |
| `method` | How Home reaches it: `run_op` over ops.catalog.v1 (`proto/ops/catalog/v1/op_catalog.proto`), `set_guard`, ops-v1's guard, or `home`, Home's own code. `set_guard` is only the operation `shed`: T1, `expires` within the contract's 36 hours, no target, caller restriction or daily limit, on an `ops_v1` entry with `guard = true`; every such entry declares it. `home` is only on Home's own entry (status `self`), which no binding reaches. A VPS app declares none: Home has no command path to the VPS |
| `tier` | Home starts a `T1` operation itself, when an error's card names it: it must undo itself (`idempotent` or `expires`) and accept the caller `agent`. Only the owner starts a `T2` one, in the application or on Home, or through the assistant when it only tightens ([Home's design](../dashboard/docs/design.md#12-operation-catalog)). Security settings, permanent deletion, spending beyond a cap, outside messages and credentials (T3) never enter the catalog |
| `undo` | `idempotent`: repeating it is harmless; `expires`: its effect ends by itself, at most `until_max_hours` (1 to 720, while the app still keeps the run) after the run; `manual`: undone by hand or by another operation |
| `effect_mode` | Optional, only with `undo = "manual"` on an entry with an `ops_v1` status: the mode of that status which is true while the run's change holds (Mailsort's `sorting_off` for `mode_off`). Home lists the run as a change in effect until it reads that mode false, whoever put the change back. Without it a run leaves nothing to put back once it ended (a batch restored, a plan switched, an application set to how it normally runs) and is never listed |
| `target` | Optional: the kind of the application's own object a run acts on, as a `Code` (Storage's `manifest`); the value Home sends is an ops.catalog.v1 `Target`. Absent: the operation takes none |
| `per_utc_day` | Optional: the limit the application itself enforces (1 to 100); absent when it has none |
| `via` | Optional: the callers the application accepts, from `RunOpInput.via` (`home`, `agent`, `owner_mcp`, `owner_home`), when it refuses the others. It mirrors the application's own refusal; absent: anyone |
| `cost` | Optional per-run caps: `source_requests` (an outside data source), `storage_requests` (the application's own object or file store), `model_microusd` (model spend). 0 means none at all; an absent cap means the run is bounded by the application's own work limits, not by a count. A `T1` operation always declares `model_microusd` (0 when it calls no model): one that calls a model without a cap is `T2` |
| `expected_signals` | Optional, at most 8: signals the run itself causes, the application's own (`source` is its entry) or Home's (`dashboard`). They belong to the run and never open an item |

The operations belong to the application's one entry that Home reaches through its Ops entrypoint: an `ops_v1`
entry, or one whose status is still `none` with `binding_pending` because Home does not bind it yet (Home then offers
none of them); Home's own
operations belong to its own entry. An application with a `run_op` operation names `operations_test`, a test of its own
(a `.test.ts`/`.test.mjs` file, or a Python service's `test_*.py`) that reads its `app.toml` and compares the ids, tier,
undo, until, target, daily limit and callers (and, for an operation that calls a model, its model spend cap) with the
operation table its code runs, and the capability `op_catalog` its status reports (capabilities are runtime facts of
`status()`, so only the application's own test can see them); the dashboard's compares its `home` operations with the
table its operation queue runs. The catalog's test reads that file (its Bazel data lists each one).
Mail Hero, Mailsort, Model Router, Personal MCP, Storage, Tasks, Todofy, Watch, recall, the links app and the
dashboard have one.

A TypeScript run ledger's `OPERATION_TABLE` (`packages/ops-kit` `OperationFacts`) is generated: the rows between
`// BEGIN service-catalog operation-table` and its `END` in the one source file of the application that holds them are
the application's `run_op` operations, in declaration order, and `--check` refuses them stale. A comment about a row
goes next to its declaration in `app.toml`. Todofy's core keeps its own hand-written table
(`todofy/worker/src/core/op-catalog.ts`) and the test that compares it.

## Jobs

`[[jobs]]` declares what an application runs on a schedule ([Jobs](jobs.md)). The steps are code; everything about when
and how is here. [scheduled_jobs.py](../tools/service-catalog/scheduled_jobs.py) checks it and writes the Go
package a VPS service compiles in, and the catalog writes the rows into the source file of a Worker that runs them.
On the VPS a job needs a CronJob of the same name under `platform/k3s` (generated for a service with `[deployment]`)
that starts every hour at the job's minute (twice an hour for a job that is itself hourly, so that the second look can
finish what the first could not), with an `activeDeadlineSeconds` at least 90 seconds above the job's own limit; the
completeness check below fails without it.

```toml
[[jobs]]
id = "example-backup"          # unique in the catalog
title = "示例每日备份"
schedule = "35 11 * * *"       # five cron fields, numbers only
time_zone = "Etc/UTC"          # a local time in an hour that a clock change can skip is refused
catch_up = "latest"            # latest: only the newest slot runs; each: every slot is its own work
timeout_minutes = 30           # ends one run
give_up_hours = 12             # after this a slot is not tried again
exclusive = "example-store"    # optional: the application's jobs that name the same thing never overlap
once_per = "day"               # optional: the slot is the local day, whatever its time is moved to in between
```

The work of a day has one time, and its CronJob looks every hour from then until it is given up, before midnight, in the
job's own time zone. The Go package has no such slot yet, so only a job with
[a program of its own](service-kit.md#releasing-to-the-vps) declares it: the Newsletter, which keeps its days itself.

## Signals

Every error an app can report has one card: what it is called, what the owner misses, who repairs it and which test
proves it. Home's pages take every name and explanation from here, and Home waits, joins and repairs by the cards
([Home's design](../dashboard/docs/design.md#11-incident-inbox)). A status still carries a severity: it orders the strip and
the digest, and a shelved error opens again when it becomes critical.

```toml
[[signals]]
code = "pending_stale"             # as the status says it; `codes = ["a", "b"]` for several with the same card
name = "邮件投递积压"                # what people see, at most 32 characters
loss = "now"                       # now, later or nothing
loss_text = "邮件到了，但任务和摘要里看不到"  # what that is, in the owner's words; none for `nothing`
repair = "claude"                  # self, op, claude or owner
wait_minutes = 60                  # how long Home waits before anyone acts
caused_by = [{ source = "todofy", code = "app_down" }]
dependencies = ["mail-hero/briefs"]
stage = "mail-to-task/deliver"
note = "先看最近一次投递的错误码，再看消费方是否在发布。"
test = "mail-hero/faults/mail-hero.fault.test.ts"
```

| Field | Meaning |
| --- | --- |
| `loss` | What the owner is missing: something at once (`now`), something once it lasts (`later`), or nothing they would notice (`nothing`, whose repair is `self`). It orders the inbox |
| `repair` | `self`: it passes, nobody acts. `op`: `op` names a ready T1 [operation](#operations) of the app (`op_app`: of another one). `claude`: the repair run changes the code or the configuration. `owner`: only they can, and `owner_step` is their smallest step; for a login that is theirs, money, a permission or deleting data |
| `wait_minutes` | How long Home waits first, 0 to 10080. Default 30 |
| `caused_by` | The errors this one follows from (`source` defaults to the card's own). While one of them is open, this one belongs to it. No circles |
| `dependencies` | The app's `[[dependencies]]` whose failure this card reports, `<app>/<id>` |
| `stage` | The flow stage that shows it, `<flow>/<stage>`. Without one only the app's own page does |
| `held` | `true`: somebody set a switch. Shown as paused, never as a fault |
| `note` | For whoever repairs it: where to look first and what not to do |
| `test` | The fault test that makes the error happen. A plugin's card may name the plugin's own test |

A plugin's cards are in the `plugin.toml` beside its code (`packages/<name>/` or `tools/<name>/`) and every app that
uses the plugin has them, so a shared error is written once. A plugin's card marked `extra` is only for the apps that ask for it.
An app takes such a card, or another app's, with `from = "<plugin or app>"` and `code`, and writes only the fields that
differ. Where a shared card's operation is not one the app has, its repair is `claude`.

Home's own cards are in `dashboard/app.toml`: about itself (`source` left out), about the account (`source =
"cloudflare"`) and about any app (`source = "*"`, such as an app that cannot be reached). An app that can report nothing
says why in `signals_none` instead of cards; so does a plugin.

A private app writes its cards in its own `app.toml`, the same way. They are no part of the public registry: `signals.py
--private` checks them beside the public ones and writes them as Home's setting `private_signals`
([Settings](ci-cd.md#settings)), under the entry that reads the app's status (`<app>-ops`). A public card cannot name a
private one as its cause, so the private card says it: `explains` lists the public errors that follow from it.

`catalog.py` refuses a card that lacks or contradicts something and writes them all to
`dashboard/worker/src/registry-signals.ts`. `completeness.py` then finds what no card can show: a dependency whose
failure nobody reports (Home itself reports an app it reads; another app needs a card's `dependencies`), and a new card
without a `test`. The cards that had none when the rule came are in `tools/service-catalog/signal_baseline.json`, which
only shrinks: `completeness.py --write-baseline` drops those that have one now. That each named test exists is checked
where the whole repository is at hand (`//.github/scripts:generated_config_test`).

## Platform capabilities

Backups, second copies, restore drills and the app switcher are parallel to every application, so a new app must not
depend on someone remembering each of them. Every `app.toml` carries one `[platform]` block that declares each
capability its profile needs, or says why it has none; [`completeness.py`](../tools/service-catalog/completeness.py)
checks the declarations against the files that wire the capabilities up, and `//tools/service-catalog:completeness_test`
fails CI on any finding.

```toml
[platform]
profile = "owner-app"          # owner-app | service | site | vps-service (the one profile of a VPS app)
state = "stateful"             # stateless: no backup, second copy or drill; a stateless app with storage adds `note`

[[platform.data]]              # one for each store the app has ("Data stores" below)
name = "Demo 备份"
kind = "files"
where = "r2:BACKUPS"
loss = "rebuildable"
max_gb = 0.5

[platform.backup]
binding = "BACKUPS"            # an R2 binding of its Workers; or job = "<k3s CronJob>"; or archive = "<contract>";
                               # or process = "<name>": its own long-running process writes it

[platform.second_copy]
namespace = "watch-copies"     # its Storage BackupObjects binding's props, paired in BACKUP_OBJECT_CALLERS; or
                               # by = "storage": Storage copies the VPS backup job's backups into its R2 bucket
                               # (platform-backup's vps-copies, kv-store-backup's kv-copies)

[platform.restore_drill]
by = "storage"                 # Storage's monthly drill (needs that copy, or the VPS backup job); self: its own drill
                               # (by = "self" may add job = "<k3s CronJob>", the CronJob that runs it)

[platform.switcher]
order = 7                      # its place inside its domain, whose apps stand together in the switcher
more = true                    # optional: under 更多, for an app opened now and then; without it, a row of the list
```

A capability that is not there says why, with a Chinese note of at most 40 characters. The reasons are `pending` (with
`handoff = "<slug>"`), `covered_by` (with `app = "<id>"`), `single_copy_by_design` (second copy only) and
`third_party_ui` (switcher only):

```toml
[platform.restore_drill]
opt_out = "pending"
handoff = "demo-copy-drill"
note = "副本格式特殊，Storage 月度演练还读不了"
```

| Profile | Backup, second copy, restore drill | Switcher |
| --- | --- | --- |
| `owner-app` (a page in the switcher) | required when stateful | required |
| `service` | required when stateful | optional |
| `site` | required when stateful | optional (it opens in a new tab) |
| `vps-service` | required when stateful | not used |

An app whose data lives on the VPS, whatever its profile, names its k3s volume claims in `[[platform.data]]`; that also
makes it one of the server's apps, as `[deployment]` does. One with workloads there and neither writes an empty
`[platform.vps]`.

What every public app declares today (generated from the `[platform]` blocks by `catalog.py`; "—" is a capability its
profile or state does not need):

<!-- BEGIN service-catalog platform-table -->
| App | Profile | State | Backup | Second copy | Restore drill | Switcher place | VPS volume claims |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `api` | owner-app | stateful | binding `BACKUPS` | `api-copies` | by storage | 9 (更多) | — |
| `books` | owner-app | stateful | binding `BACKUPS` | `books-copies` | by storage | 8 | — |
| `books-convert` | vps-service | stateless | — | — | — | — | — |
| `codex-gateway` | vps-service | stateless | — | — | — | — | `newsletter-auth` |
| `dashboard` | owner-app | stateful | binding `BACKUPS` | `home-copies` | by storage | 1 | — |
| `fleet` | owner-app | stateless | — | — | — | 2 | — |
| `flows` | owner-app | stateful | binding `BACKUPS` | `flows-copies` | by storage | 2 (更多) | — |
| `kv-store` | vps-service | stateful | job `kv-store-backup` | by storage | by storage | — | `kv-store-data` |
| `links` | owner-app | stateful | binding `BACKUPS` | `links-copies` | by storage | 8 (更多) | — |
| `mail-hero` | owner-app | stateful | binding `BACKUP_STORE` | `mail-hero-copies` | by storage | 2 | — |
| `mailsort` | owner-app | stateful | binding `BACKUPS` | `mailsort-copies` | by self | 4 | — |
| `memory` | owner-app | stateful | binding `BACKUPS` | `memory-copies` | by storage | 10 (更多) | — |
| `model-router` | owner-app | stateful | binding `BACKUPS` | one copy by design | by self | 3 | — |
| `money` | owner-app | stateful | binding `BACKUPS` | `money-copies` | by storage | 2 | — |
| `newsletter` | vps-service | stateful | job `platform-backup` | by storage | by storage | — | `newsletter-config`, `newsletter-data` |
| `newsletter-console` | owner-app | stateless | — | — | — | 1 | — |
| `personal-mcp` | service | stateful | binding `BACKUPS` | `personal-mcp-copies` | by self | — | — |
| `piano` | owner-app | stateful | binding `BACKUPS` | `piano-copies` | by storage | 9 (更多) | — |
| `platform` | vps-service | stateless | — | — | — | — | `observer-state`, `platform-state` |
| `recall` | owner-app | stateful | archive `recall-archive-v1` | one copy by design | by self | 6 | — |
| `storage` | owner-app | stateful | binding `STORAGE_BACKUPS` | `storage-copies` | by self | 4 | — |
| `tasks` | owner-app | stateful | binding `BACKUPS` | `tasks-copies` | by storage | 1 | — |
| `todofy` | owner-app | stateful | binding `BACKUPS` | `todofy-copies` | by storage | 3 | — |
| `traces` | service | stateful | binding `BACKUPS` | `traces-copies` | by storage | — | — |
| `ui` | owner-app | stateless | — | — | — | 6 (更多) | — |
| `watch` | owner-app | stateful | binding `BACKUPS` | `watch-copies` | by self | 7 | — |
| `website` | site | stateless | — | — | — | 5 (更多) | — |
| `website-relay` | service | stateless | — | — | — | — | — |
<!-- END service-catalog platform-table -->

### Data stores

An app's data may live in D1, in a Durable Object's SQLite, in R2 or in a VPS volume, and nothing but its
configuration used to say which. `[[platform.data]]` names every one of them exactly once:

| Field | Meaning |
| --- | --- |
| `name` | its Chinese name, at most 24 characters |
| `kind` | `table` (D1, a Durable Object, a SQLite file on a volume) or `files` (R2, a directory on a volume) |
| `where` | `d1:<binding>`, `r2:<binding>`, `do:<class>` or `volume:<k3s claim>` |
| `loss` | what losing it costs: `irreplaceable`, nothing else holds it, so the app needs a backup; `rebuildable`, it is written again from another source (a backup bucket, from the data it copies); `expires`, it is deleted by age on its own |
| `max_gb` | the size it should stay under, well above today's; a D1 database or Durable Object holds at most 10 GB |

The check compares them with the bindings and migrations of the app's Workers and with the k3s claims. A new database,
bucket, class or volume without its row fails CI with the `where` to add (`PLATFORM_DATA_MISSING`), as do a row nothing
is configured for (`PLATFORM_DATA_UNKNOWN`), a store declared twice or by two apps (`PLATFORM_DATA_DUPLICATE`) and an
irreplaceable store in an app without a backup (`PLATFORM_DATA_UNPROTECTED`). The private applications are held to the
same.

Home compares `max_gb` with what Cloudflare measures: a public app's database or bucket over it raises
`d1_store_over_limit` or `r2_store_over_limit`, beside the account's own allowance (`d1_storage_high`,
`r2_storage_high`), with the store's size among the metrics
([`store-limits.ts`](../dashboard/worker/src/store-limits.ts), region `store-limits`). Cloudflare's analytics
give one total for all Durable Objects, a volume is only seen as the server's disk (Fleet's `disk_high`), and the private
applications' limits stay in their own declarations, so those are declared but not compared.

What every public app stores (generated from those declarations by `catalog.py`):

<!-- BEGIN service-catalog data-table -->
| App | Data | Store | If lost | At most |
| --- | --- | --- | --- | --- |
| `api` | 程序、权限与钥匙的摘要 | Durable Object `ApiState` | irreplaceable | 0.5 GB |
| `api` | 程序入口备份 | R2 `api-backups` | rebuildable | 0.1 GB |
| `books` | 书架、阅读进度与批注 | Durable Object `BooksState` | irreplaceable | 1 GB |
| `books` | 原书文件与书架备份 | R2 `books-backups` | irreplaceable | 20 GB |
| `books` | 转换后的书 | R2 `books-files` | rebuildable | 10 GB |
| `codex-gateway` | Codex 登录 | volume `newsletter-auth` | rebuildable | 1 GB |
| `dashboard` | Home 巡检与运维状态 | Durable Object `HomeState` | irreplaceable | 0.5 GB |
| `dashboard` | Home 运行时设置 | D1 `home` | rebuildable | 0.1 GB |
| `dashboard` | Home 备份 | R2 `home-backups` | rebuildable | 0.2 GB |
| `fleet` | 服务器上报、历史与指标 | Durable Object `FleetState` | expires | 0.2 GB |
| `flows` | 每次运行的记录，和看过的变化 | Durable Object `FlowsState` | irreplaceable | 1 GB |
| `flows` | 自动化的备份 | R2 `flows-backups` | rebuildable | 0.5 GB |
| `kv-store` | KV、文件与全文索引 | volume `kv-store-data` | irreplaceable | 20 GB |
| `links` | links 短链接库 | D1 `links` | irreplaceable | 0.1 GB |
| `links` | links 备份 | R2 `links-backups` | rebuildable | 0.1 GB |
| `links` | links 备份进度 | Durable Object `LinksBackup` | rebuildable | 0.1 GB |
| `mail-hero` | mail-hero 主库 | D1 `mail-hero` | irreplaceable | 1 GB |
| `mail-hero` | mail-hero 邮件存储 | R2 `mail-hero-store` | irreplaceable | 1 GB |
| `mail-hero` | mail-hero 备份 | R2 `mail-hero-backups` | rebuildable | 2 GB |
| `mail-hero` | mail-hero 调度状态 | Durable Object `MailCoordinator` | rebuildable | 0.1 GB |
| `mailsort` | mailsort 分拣记录 | Durable Object `MailsortState` | irreplaceable | 0.5 GB |
| `mailsort` | mailsort 备份 | R2 `mailsort-backups` | rebuildable | 0.5 GB |
| `memory` | 记忆与每次修改 | Durable Object `MemoryState` | irreplaceable | 0.5 GB |
| `memory` | 记忆备份 | R2 `memory-backups` | rebuildable | 0.1 GB |
| `model-router` | Model Router 请求元数据 | D1 `model-router` | expires | 1 GB |
| `model-router` | Model Router 七天请求内容 | R2 `model-router-request-bodies` | expires | 0.5 GB |
| `model-router` | Model Router 每日备份 | R2 `model-router-backups` | rebuildable | 0.5 GB |
| `model-router` | Model Router 任务进度 | Durable Object `RouterEngine` | rebuildable | 0.1 GB |
| `money` | 钱的流向账目 | Durable Object `MoneyState` | irreplaceable | 0.5 GB |
| `money` | 钱的流向备份 | R2 `money-backups` | rebuildable | 0.3 GB |
| `newsletter` | Newsletter 期刊与归档 | volume `newsletter-data` | irreplaceable | 20 GB |
| `newsletter` | Newsletter 编辑配置 | volume `newsletter-config` | rebuildable | 1 GB |
| `personal-mcp` | Personal MCP 工作与订阅 | Durable Object `SubscriptionStore` | irreplaceable | 0.5 GB |
| `personal-mcp` | Personal MCP 备份 | R2 `personal-mcp-backups` | rebuildable | 0.2 GB |
| `piano` | 谱架、笔迹、段落与练习记录 | Durable Object `PianoState` | irreplaceable | 1 GB |
| `piano` | 乐谱原文件与谱架备份 | R2 `piano-backups` | irreplaceable | 20 GB |
| `platform` | VPS 备份任务进度 | volume `platform-state` | rebuildable | 21 GB |
| `platform` | VPS 观测上报状态 | volume `observer-state` | rebuildable | 0.0625 GB |
| `recall` | recall 浏览记录与索引 | Durable Object `RecallState` | irreplaceable | 1 GB |
| `recall` | recall 正文存储 | R2 `recall-store` | irreplaceable | 1.5 GB |
| `storage` | Storage 文件目录 | Durable Object `StorageState` | irreplaceable | 0.5 GB |
| `storage` | Storage 备份 | R2 `storage-backups` | rebuildable | 1.5 GB |
| `tasks` | Tasks 任务库 | D1 `tasks` | irreplaceable | 1 GB |
| `tasks` | Tasks 备份 | R2 `tasks-backups` | rebuildable | 0.2 GB |
| `tasks` | Tasks 定时任务进度 | Durable Object `TaskJobs` | rebuildable | 0.1 GB |
| `todofy` | todofy 主库 | D1 `todofy` | irreplaceable | 1 GB |
| `todofy` | todofy 备份 | R2 `todofy-backups` | rebuildable | 1 GB |
| `todofy` | todofy 调度状态 | Durable Object `TodofyCore` | rebuildable | 0.1 GB |
| `traces` | 请求追踪近两周 | Durable Object `TracesState` | irreplaceable | 2 GB |
| `traces` | 请求追踪归档与备份 | R2 `traces-backups` | irreplaceable | 5 GB |
| `watch` | Watch 监视与变化 | Durable Object `WatchState` | irreplaceable | 0.5 GB |
| `watch` | Watch 页面证据与截图 | R2 `watch-evidence` | irreplaceable | 0.5 GB |
| `watch` | Watch 备份 | R2 `watch-backups` | rebuildable | 0.3 GB |

Declared sizes by type of store: D1 4.2 GB in 6; Durable Object 10.7 GB in 19; R2 66 GB in 22; volume 63.0625 GB in 6.
<!-- END service-catalog data-table -->

### Features only Cloudflare has

A service can move to the VPS when it uses only what workerd runs by itself, or reaches the rest through the service
framework ([Without Cloudflare](service-kit.md#without-cloudflare)). A top-level table of an app's `wrangler.toml` that
workerd does not run is named under `[platform.cloudflare_only]`, with what would take its place:

```toml
[platform.cloudflare_only]
browser = "搬到 VPS 时改用自己跑的无界面浏览器服务"
```

One that is missing, or named and not used, fails CI and the app's own build (`PLATFORM_CLOUDFLARE_ONLY`). Bindings to
other Workers need no line: they are `[[dependencies]]`.

### Clocks

Whatever wakes an app by the clock, a cron of its Worker or a CronJob on the VPS, is either the look of one of its
[jobs](#jobs) or a poll, which it names under `[platform.polls]` with why a missed one owes nothing:

```toml
[platform.polls]
"*/30 * * * *" = "巡检：漏一次由下一次补上"     # a Worker's cron line, or a CronJob's name
```

One that is neither, or a poll that no longer exists, fails CI (`PLATFORM_CLOCK`), in the private applications too. A
suspended CronJob is no clock: a release or a person starts it. A job's cron is its hourly look
(`17 * * * *` for one due at 10:17), never its own time.

### What the check compares

What each declaration needs in the repository: a `binding` is an R2 binding of the app's Workers; a `job` is a CronJob
in `platform/k3s` whose `BACKUP_DATABASES` names the app; an `archive` is a contract under `contracts/`; a `process` backup has a `backup_stale` [card](#signals); a second copy is
exactly one Storage `BackupObjects` binding with that namespace, whose pair Storage's `BACKUP_OBJECT_CALLERS` holds, and
one `by = "storage"` a `job` backup Storage keeps a fixed client for (`STORAGE_JOB_COPIES` in
`tools/service-catalog/catalog.py`) with that copy's `<name>_copy_stale` among Storage's cards; every second copy of a
public app also has a file in the [rebuild drill](../tools/rebuild-drill/README.md)'s `apps/` that names its namespace
(and the app, where several share one backup job), and its app stands in that drill's `BUILD.bazel`, so the copy is known
to bring the app back on a new account; a
drill `by = "storage"` needs a public second copy the drill does not leave out (`storage/worker/src/drill.ts`
`DRILL_EXCLUDED`) or the VPS backup job, `by = "self"` the app's
`restore_drill_failed` and `restore_drill_stale` cards or, with `job`, that CronJob; a switcher place, the app's row in its domain. A `pending`
opt-out names an open `handoff/<slug>.md`: archiving that handoff while the capability is still pending fails the
check, so a gap is closed or stays tracked, without dates. `covered_by` names an app that declares the capability.

The reverse holds too, so nothing deployable is unowned: an R2 binding whose name contains `BACKUP` is its app's declared
backup, or the bucket its declared VPS `job` fills through the app's own Worker; a `BackupObjects` binding is a declared
second copy; every public `BACKUP_OBJECT_CALLERS` pair, every switcher row, every k3s CronJob named for a backup, drill or snapshot (an app's backup `job` or drill `job`), every database a backup job names and every k3s volume
claim belongs to exactly one declaration.

Every k3s workload (Deployment, StatefulSet, DaemonSet, CronJob) says which app it belongs to, so Fleet shows it under
that app without a list of its own: its `app.kubernetes.io/part-of` label (on the object, or added by its directory's
`kustomization.yaml`) is the id of an app on the server (one with a `volume:` store, `[deployment]` or `[platform.vps]`), and its `fleet.ziyixi.science/workload` alias
(lowercase, at most 32 characters, unique across both repositories) sits on it and on its Pods. A private workload names
the application whose directory holds it. A missing or wrong label is a `PLATFORM_WORKLOAD_*` finding. Fleet's
alerts on those workloads (a Deployment not ready, a CronJob whose last run failed) follow from their state, so a new
workload is watched as soon as it is labelled ([Fleet](../fleet/README.md)). An `ops_v1` VPS app takes Fleet's [cards](#signals) of the codes
Fleet adds to its status (`workload_unready`, `workload_job_failed`, `workload_image_pull_failed`).

The private applications follow the same rules. A private application is a directory of the private repository with an
`app.toml` holding a top-level `target` and the same `[platform]` block (Home's tiles stay in the private catalogue).
The private-check job runs `completeness.py --private private` on the pinned checkout: it applies the same declaration
rules (a `covered_by` may name a public app; `pending` names a handoff in the private repository's `handoff/`), reads
the evidence from the files under each application's directory (its Worker configs, its k3s manifests and the volume
claims its installer creates, `backup_stale` for a `process` backup, `restore_drill_stale` or `restore_check_stale` for
its own drill, its page's `mountAppSwitcher` `extra` with its domain for a switcher place), and finds every Worker config, k3s
workload, backup or drill CronJob and volume claim that no application declares. A second copy is a Storage
`BackupObjects` binding whose `app` starts with `private-`; Storage's drill does not restore those, so a private drill is
`by = "self"`. The job's log prints finding codes only; `--names` prints them in full on a local checkout.

`[[platform.held_credentials]]` lists credentials no Worker secret holds that a rebuild on another account or machine
must find again (`name`, `held_in` = `do_state` | `k8s_secret` | `k8s_volume` | `owner_device` | `external`,
`vault`, and a `note` when it stays out of the vault). `completeness.py --vault-checklist` prints, by name only, those
marked for the vault together with every `manual_secrets` and `owner_machine_secrets` entry, but the Worker's
`release_secrets` (a subset of `manual_secrets` that every release writes again from its own inputs, such as Home's ops
policy and private registration parts) and its `derived_secrets` (a subset of `owner_machine_secrets` that the owner's
machine writes from the vault itself, Home's `VAULT_FINGERPRINTS`).

Each app's Ops status reports the fingerprints of the vaulted credentials it holds (contracts/ops-v1 `credentials`), and
Home compares them with the vault's own (`vault_copy_stale`, `vault_copy_unchecked`). Their names are generated:
`VAULT_CREDENTIALS` between `// BEGIN service-catalog vault-credentials` and its `END`, in the one source file of the app
that reports them, holds the app's name and every vaulted Worker secret and `do_state` credential of its app.toml. Every
public app with such credentials holds exactly one region, so a credential added to app.toml is reported or the check
fails. `catalog.VAULT_REPORT_EXEMPT` names the apps that report none, each with its reason: the website relay, whose
token the vault still files under the website.

## Generated outputs and consumers

Two lists other apps read follow the `[platform]` declarations: Storage's `BACKUP_OBJECT_CALLERS`
([`storage/wrangler.toml`](../storage/wrangler.toml), region `second-copy-callers`: each declared second copy's binding
props, plus the private applications' pairs as the file holds them) and the switcher's rows
([`packages/ui-shell/src/apps.ts`](../packages/ui-shell/src/apps.ts), region `switcher`: the group from `domain`, order and
`more` from `[platform.switcher]`, name, icon, accent, host and path from the app's page entry). Fleet's app names
([`fleet/web/src/apps.ts`](../fleet/web/src/apps.ts), region `vps-apps`: each app on the server and its first
entry's name) group the server's workloads by their `app.kubernetes.io/part-of` label, and
[`job-records.ts`](../fleet/worker/src/job-records.ts) (region `fleet-day-jobs`) names the server's `once_per` jobs,
which Fleet reports from the runs of their CronJobs. A new app with a second copy, a
switcher row or k3s workloads edits only its own directory; regenerating writes them. By hand come only a second copy's
file in the [rebuild drill](../tools/rebuild-drill/README.md) and its namespace in Storage's
`BACKUP_ROLLING_RETENTION`. The private applications' rows
never enter that file: `.github/scripts/private_catalog.py` adds each entry's `domain` and each private app's place (`[platform.switcher]`
order, and its one page entry: its `apps` or `hidden` entry with a `url`, or a service's one entry with a `url`) to
the private catalogue's `switcher`, Home makes the rows from it (its `ShellApps` entrypoint), and every owner page's
Worker binds that entrypoint as `SHELL` and writes the rows into its page ([ui-shell](../packages/ui-shell/README.md)),
so every app's switcher lists the same apps. A private app is always a row: `more` is refused there. The same script adds the catalogue's `callers`: the app behind each private
caller of the Model Router (`props.app` of its `model-router` binding), which `ShellApps` names to the Router's Worker
for its own page. Home's binding to each `ops_v1` entry's Ops
entrypoint, that binding's `[[dependencies]]` in `dashboard/app.toml` (region `ops-dependencies`) and its `OpsApp` type
follow the entries the same way (regions `ops-bindings` and `ops-apps`), and so does
Personal MCP's binding to each app that [declares tools for the assistant](../tools/assistant/README.md) with
`[plugins.assistant]` (`personal-mcp/wrangler.toml` region `assistant-bindings`), and 程序入口's to each app that
[programs may call](../tools/programs/README.md) with `[plugins.programs]` (`api/wrangler.toml` region
`programs-bindings`). The plain
Worker release jobs follow the Workers and their bindings (from [`ci_jobs.py`](../tools/service-catalog/ci_jobs.py)),
all in [`deploy.yml`](../.github/workflows/deploy.yml) (regions `controlled-deploys` and `controlled-outputs`,
[desired state](../tools/deploy-state/README.md#desired-state)); [`ci.yml`](../.github/workflows/ci.yml) only uploads
each Worker's archive (region `worker-artifact-uploads`). Each release unit's job waits for `ui` (the first
one, `ci_jobs.CANARY`), the units it binds and the VPS releases of `ci_jobs.VPS_WAITS`, and Home's job (`deploy.yml`
region `home-deploy`) waits for every unit it binds; the private lane's Home release gets its secrets from region
`home-deploy-secrets` of [`private-deploy.yml`](../.github/workflows/private-deploy.yml);
the website's job, which `ci_jobs.HAND_KEPT` names, stays hand-written in `deploy.yml`. The VPS services' image and
release jobs are generated the same way ([`vps_jobs.py`](../tools/service-catalog/vps_jobs.py); `ci.yml` regions
`vps-image-outputs` and `vps-images`, `deploy.yml` regions `vps-outputs` and `vps-deploys`). The apps a dispatch of CI
may name (`ci.yml` region `dispatch-options`) are every release unit. The reconcile's Worker list (its comparison matrix
and the `record_app` choices, [`personal-cloud-reconcile.yml`](../.github/workflows/personal-cloud-reconcile.yml)
regions `reconcile-matrix` and `reconcile-record-options`) is every unit the shared release recipe publishes. The recipe
([`worker-release.yml`](../.github/workflows/worker-release.yml)) has no step for one ordinary app: it runs
[`release.py`](../tools/cloud-release/release.py), which reads what differs from the app's files
([`release_unit.py`](../tools/cloud-release/release_unit.py)). `catalog.py` checks the one part of it that is written
by hand, a row's optional `[workers.release]`, and generates the secrets: each job passes, and the recipe declares and
hands on (regions `release-secrets` and `release-secret-env`), exactly the GitHub secrets the units' deploy wrappers
name on their `// deploy-vars-inputs secrets:` lines, plus each Worker's secrets map. An input `<APP>_ACCESS_OWNER`
without a GitHub secret of its own takes Home's owner; any other name `config/github-secrets.toml` does not hold stops
the generator.

Six lists outside the apps' directories name the apps, each with its other members kept by hand: the pnpm workspace's app packages ([`pnpm-workspace.yaml`](../pnpm-workspace.yaml) region `app-packages`: every
directory under an app's own that holds a `package.json`), the repository audits' roots
([`BUILD.bazel`](../BUILD.bazel) `APP_ROOTS`, region `app-roots`), the catalog tests' data
([`tools/BUILD.bazel`](../tools/BUILD.bazel) `APP_TEST_DATA`, region `app-test-data`: each app's `config`, its
second Worker's too, or the target `catalog.TEST_DATA_TARGETS` names), the VPS services Flux releases
([`tools/flux-release/BUILD.bazel`](../tools/flux-release/BUILD.bazel), region `released-services`), the generated files
among [Flux's releases](../platform/flux/releases/kustomization.yaml) (region `flux-releases`) and the workloads the
status API reports ([`runtime.json`](../platform/k3s/platform/runtime.json): a service made from `[deployment]` says on
its own `/healthz` which release it is, and Deploy waits for that). They are checked where those files are, a checkout
and the audit staging of `//.github/scripts:generated_config_test`; `test_dependency_workspaces` and `test_audit_sources` still compare the
whole lists with the tracked files. After a new `package.json`, `pnpm install` writes its lock importer.

The check above proves the repository consistent, not that a declared capability runs. Home closes that loop at run
time: [`capability-report.ts`](../dashboard/worker/src/capability-report.ts) (region `capability-reports`) lists, for
each declared backup, second copy and restore drill, the status that reports its evidence and the counter: the app's own
`last_backup_at` (a `binding` or `process` backup), `second_copy_at_ms` (a namespace copy) and `restore_drill_age_hours`
(`by = "self"`; Storage's own is `drill_storage_age_hours`), or Storage's `<name>_backup_age_hours` (a `job` backup),
`<name>_copy_age_hours` (`by = "storage"`) and `drill_<caller>_age_hours` (a drill `by = "storage"`, the caller being the
copy's `BackupObjects` app, or `<name>` for a VPS backup's), `<name>` being the job's client in Storage: `vps` for
`platform-backup`, `kv` for `kv-store-backup`. Home's own backup, second copy and drill are its own
conditions, and an `archive` backup reports nothing Home reads. Generation refuses a declared capability whose evidence no status Home keeps
can report. Home's digest raises `capability_unreported` for a source whose fresh status has not reported a declared
capability for longer than its deadline (a backup 26 hours, a second copy 3 days, a drill 35 days;
[design §5.5](../dashboard/docs/design.md)). A private app's rows travel in Home's private catalogue (`capabilities`):
`.github/scripts/private_catalog.py` adds them after the private revision writes its catalogue
(`completeness.private_capabilities`), from each private app.toml's `[platform]` and the app's entries (those whose id
is the app's directory name or starts with it and a hyphen), read from the one entry Home reads as an ops-v1 status
(`body = "ops_v1"`): `last_backup_at` for any backup, `second_copy_at_ms` for its namespace copy,
`restore_drill_age_hours` for its own drill. A private app without such an entry has nothing Home can watch; a status
entry no app (or two) owns fails the generation. The same step adds each entry's app directory as the parent sees it
(`fix_roots`, `completeness.private_fix_roots`: `private/<dir>`), which Home names to the repair run as the place where a change for that entry's items most likely starts
([design §14](../dashboard/docs/design.md#14-guardrails)).

[`dashboard/worker/src/registry.ts`](../dashboard/worker/src/registry.ts) receives the catalog's Home entries
and Worker-to-entry mapping. [`registry-operations.ts`](../dashboard/worker/src/registry-operations.ts) supplies
`REGISTRY.operations`, which Home validates and GetRegistry omits, and
[`registry-jobs.ts`](../dashboard/worker/src/registry-jobs.ts) the declared jobs of the page 后台任务. The external self-hosted-services entry, flows and runtime behavior
remain explicitly maintained outside these regions. The independent cloud-config generator owns public
[`resource-identities.ts`](../dashboard/worker/src/resource-identities.ts), consumed outside catalog regions.

Each TypeScript run ledger receives its `OPERATION_TABLE` rows (see Operations above).

[`infra/access.tf`](../infra/access.tf) receives the owner application map, including Fleet, and Personal MCP's
connection map (`personal_mcp_ops_apps`). It preserves Terraform addresses, policy attachments
and `prevent_destroy`. Policy rules, the connections' OAuth settings and service-token policy, Fleet's exact machine
receipt bypass with independent HMAC authentication, the frozen Mail Hero backup application and Platform's separate machine/Tunnel objects stay explicitly
maintained outside catalog regions. The catalog does not take over identity providers or secret values.
An actual Access change requires the normal reviewed OpenTofu plan and gated apply; generation performs neither.

Five documents carry generated tables (`catalog.GENERATED_DOCS`): the root [README](../README.md) every app's Home
name, description and host (region `app-table`), [AGENTS](../AGENTS.md) each app's row of what to read first
(`agent-index`: a row that is there stays as written, a new app gets one and a removed app loses its own),
[second copies](backup-second-copies.md) each stateful app's backup, second copy and restore drill
(`second-copy-table`), [CI/CD](ci-cd.md) every release unit's job, predecessors and action (`release-table`), and this
page the domains (`domain-table`), the coverage table (`platform-table`) and the list of data stores (`data-table`);
[rebuild.md](rebuild.md)'s plan and app table come from `rebuild_order.py`. The Markdown-free audit staging skips them;
`test_completeness` and `//tools/new-app:new_app_test` check them with the documents.

The Wrangler safety checks, desired-drift comparison and infrastructure output check read the same
Worker-config map from the catalog. Their independent host, secret, resource and provider guards
continue to validate the underlying configs and generated literals.

The Python API is deliberately narrow:

```python
sys.path.insert(0, str(REPO / "tools" / "service-catalog"))
from catalog import load_catalog

catalog = load_catalog(REPO)
catalog.apps                   # app ID -> validated manifest; alphabetical order
catalog.worker_configs()       # Worker name -> repository-relative production config
catalog.configs                # Worker name -> parsed committed Wrangler config
catalog.entries                # normalized public Home metadata, in position order
catalog.workers                # normalized Worker mapping, in position order
catalog.access                 # public paths plus Wrangler-derived destinations
catalog.operations             # normalized operations with their entry, in entry order
catalog.platform               # app ID -> normalized [platform] (completeness.py checks it)
```

CI discovers check/release facades in native Bazel metadata. The catalog owns service identity/presentation, not
another dependency map. A metadata edit is published only where actual build/release dependencies consume it.

## Adding or changing a service

A new owner app starts from the template: `python3 tools/new_app.py <id> --name 名称 --description "一句话" --domain <domain>` (or
`bazel run //tools:new_app -- <id> …`, with the locked pnpm and Prettier) writes
`<id>/` (one Worker on `<id>.<zone>` behind Access with an `Ops` entrypoint, its tests, deploy wrapper and bundle
budget) from [tools/new-app/template](../tools/new-app/template), then runs every generator and
`pnpm install --lockfile-only`. Outside `<id>/` only its signals are written by hand: a row in the signal table of
[contracts/ops-v1](../contracts/ops-v1/README.md) and its line in `contractSignals()` of
`dashboard/worker/test/registry.test.ts`. `//tools/new-app:new_app_test` makes an app
on a staged copy of the files the generators read and fails when `new_app.py` itself changes a file outside its
directory, or when a check of the generated files fails. `--target vps` writes a Go program on the VPS instead, from
[tools/new-app/template-vps](../tools/new-app/template-vps) (`:new_vps_app_test`). The Worker template declares its owner Access application.
After Infra apply creates it, follow the app's README to record the identities and audience. Declare the app's
`[platform]` capabilities once it holds data. For any other service:

1. Add an application-owned manifest and, for Cloudflare, the committed production config and its
   normal deploy wrapper, declared on the shared core `tools/cloud-config/worker-deploy.mjs` (as Watch's
   is) rather than copied from another app. Add actual service bindings only when the receiving
   application's contract requires them. The deploy library must depend on the Worker's generated secret manifest,
   `//tools/cloud-config/secrets:<worker>` (regenerate to create it): that dependency is what makes a change to the
   Worker's declared secrets select its release, and only its release.
2. Choose unused entry and Worker positions. Declare existing UI metadata and same-origin probe
   paths. A Worker with `ACCESS_AUDIENCE` must have its exact Access application key in the manifest, and each further
   `<NAME>_ACCESS_AUDIENCE` its connection.
3. Regenerate, inspect both output diffs and run the catalog, Wrangler and infrastructure checks.
   Resource creation, identities and secrets remain explicit work in their existing owning files.
4. Declare its `[platform]` block ([Platform capabilities](#platform-capabilities)) and run
   `python3 tools/service-catalog/completeness.py`: each finding names the capability and the file to change.
5. Add the application's public root `:check` and tagged `:release` facades with actual dependencies. The static
   publication job and ordering must also match its real release contract. Metadata alone never authorizes billing,
   data import or access to another service.

Special policies remain explicit: the backup application is frozen; Email Routing and the root mailbox are outside this catalog. Keep
those exceptions in their owning contracts rather than adding general-purpose escape hatches here.

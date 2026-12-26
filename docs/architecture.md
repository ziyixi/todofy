# Service boundaries

One repository manages Cloudflare applications, a static website, browser extensions, the Tasks Mac app and the VPS's
k3s workloads.
The [service catalog](service-catalog.md) owns inventory/presentation, including the runtime operations each application
declares for Home; application configs and code own behavior, and each application's own test holds its declared
operations equal to its code.
[HANDOFF](../HANDOFF.md) and its `handoff/` files hold current work, apart from released facts. This page describes the committed design,
not a live production check.

## Data and communication

```mermaid
flowchart LR
  Mail[Forwarded mail] --> Hero[Mail Hero]
  Hero -->|frozen webhook| Todofy
  Tasks -->|private Mail API| Todofy
  Hero -->|tiers, briefs: read only| Mailsort & Todofy
  Mailsort -->|today's counts: read only| Hero & Todofy
  Todofy -->|machine reports| Newsletter
  Watch -->|changes and failures: read only| Flows[自动化]
  Flows -->|create-only task| Tasks
  Flows --> Books
  Gmail <-->|own labels and Inbox only| Mailsort
  Browser[Chrome / Orion extension] --> Recall
  Recall -->|confirmed archive| Dropbox
  Todofy --> Router[Model Router]
  Mailsort --> Router
  Books --> Router
  Flows --> Router
  Convert[Books converter on VPS] -->|asks for work| Books
  Newsletter --> Router
  Router --> OpenAI[OpenAI API]
  Router --> Claude[Claude API]
  Router --> Gemini[Gemini API]
  Router --> WorkersAI[Workers AI]
  Router --> Codex[Subscribed Codex gateway on VPS]
  Assistant[Personal assistant, any vendor] <-->|OAuth MCP| MCP[Personal MCP]
  Programs[Programs, a key each] -->|HTTPS or MCP| Entry["程序入口: the apps that declare it"]
  MCP -->|private app APIs| Tasks
  MCP --> Recall
  MCP --> Watch
  MCP -->|days of the ledger| Money[Money]
  MCP --> Books
  MCP --> Home
  Notion -->|validated content snapshot| Website[Static website]
  Relay[Website relay] -->|daily / owner dispatch| Actions[GitHub Actions]
  Actions -->|attested manifests| Flux[Flux on the VPS]
  Flux --> Newsletter & Codex & Convert & Platform[Platform runtime] & KV[KV store]
  Observer[Observer] -->|bounded signed report| Fleet
  Fleet -->|status projections| Home
  Services[Every VPS service] -->|spans, OTLP| Traces
  Traces -->|request timelines| Home
```

The apps form five [domains](service-catalog.md#domains): work, mail, info, money and platform. The platform serves the
other four and does not depend on them; between two domains there are only proto interfaces, never each other's storage
(rule ISOLATION, `tools/service-catalog/domains.py`).

Each app owns its storage and behavior. Apps do not import another app's implementation, configuration or test tools.
Cross-app traffic uses declared proto APIs/events/service bindings. Only these directories provide shared code:

| Directory | Responsibility |
| --- | --- |
| `proto/` | IDL, generated types, wire codecs, HTTP transcoder/client |
| `contracts/` | Consumer semantics, generated schemas, dependency-free rules and frozen compatibility fixtures |
| `packages/` | Shared auth, the owner-app front door with its Status responses and metered Durable Object store, the UI kit and offline shell, planning UI, dates, model clients, backup copies, jobs, tracing, the ops run ledger and the Go service framework, compiled into actual users |
| `tools/` | Build, test, configuration and operator tooling; never imported by shipped app source |

When a second app needs the same code, it moves into `packages/` (runtime) or `tools/` (tests, build, deploy) instead
of being copied. `.github/scripts/test_shared_code.py` counts, per app, the lines that match another app token for token
(70-token windows, comments ignored) and fails an app whose count rises more than 20 lines above
`shared_code_baseline.json` (its `--write-baseline` keeps a fall and never records a rise or a new owner); it also
refuses BUILD labels that name another app or that point from shared code into an app.

Bazel libraries and root check/release facades declare actual dependencies. The [CI graph](ci-cd.md) follows those
edges rather than maintaining a second path-to-consumer map. Third-party resolution stays in the existing locks.

## Interfaces and compatibility

Owner APIs use root proto descriptors, typed clients/transcoders and the wire JSON profile. Authentication and
mutation Origin/CSRF checks happen before body reads. Pages are bounded/indexed; raw attachment/blob streams remain
outside JSON transcoding under the same authentication and private response rules.

Every owner page opens from the owner's device ([offline shell](../packages/offline-shell/README.md)): the page and its
files are kept there, and a login that ran out is renewed when the service refuses a read, after which the page looks as
before. It loads itself again for nothing else: a new release is there at the next open. Only 书架 and 练琴, which work
without a network, go over to one by loading again while nobody looks. The service still checks the login of every read.
Pages of states, counts and public text also show the answers they were given last while they read again; the pages of
mail, money, tasks, browsing and watched sites keep none.

Fleet's owner API is read-only. Machine interfaces have their own narrow authentication; they never inherit owner
permissions implicitly. Personal MCP uses the official managed-OAuth MCP handler and native private app clients.
Platform only answers what runs: it accepts no command, YAML, path or URL, and starts nothing.

Golden bytes and legacy fixtures prove compatibility with persisted events and restored data; they are not obsolete
because routes moved to proto. The [dated old-client windows](history.md#owner-api-compatibility) closed on 2026-12-11. Historical
column/event/resource identities remain stable even when their display or current owner changes.

## Tasks and planning

Tasks owns task/project/label/filter content, history, planning facts/dependencies, Plan, Goals, Focus, timers and GTD.
Its PWA and Mac app read generated APIs and bounded pages, with details loaded on demand. No code reads or writes
Todoist.

Todofy keeps mail/summary data. Tasks reads its private Mail entry and creates a task only on explicit conversion.
An app sends the owner a reminder through create-only TaskInbox under its own name; 自动化 does so for watched pages.
Personal MCP uses its declared generic Tasks API access. A drag into a day changes the execution queue, not the real
due date or Deadline.

Planning components/date rules are packages, not services. The [Tasks design](../tasks/docs/design.md) and
[backup](../tasks/docs/backup.md) own task semantics and recovery.

## Home

Home is a launcher and content-free operations view, not a second administrator of app storage. It uses registered
Ops/service bindings, fixed public probes, bounded platform metadata and, with an optional read-only token, the latest
conclusions of an allowlist of this repository's workflows on `main` (ids, codes and times only). HomeState performs
scheduled observation, canary/digest, usage and drift work; the edge Worker forwards pre-encoded views with the existing
caching rules.
Home may forward an operation of the catalog to its app, as its guardrails accept it (the one an error's card names, or
the owner's own command), through that app's Ops entrypoint; the VPS apps have no operation. The app performs the
operation itself, and Home keeps only the run's codes, numbers and ids, never business content.

It never reads app D1/R2, private configuration or business bodies. Fleet projects VPS/Newsletter/Codex status,
the platform runtime's releases included; Home does not SSH to the VPS. An entry with no status of its own declares
why in the [service catalog](service-catalog.md). Website reachability and content-sync evidence are separate
observations. Missing, stale or failed observations do not inherit a previous success as current health.

Refresh, drift, probes and the GitHub Actions read have explicit request budgets. Guarding affects only supported
deferrable work, expires, and preserves manual overrides. Alerts can be dismissed per occurrence; dismissal neither
fixes state nor authorizes replay. The digest of current warnings is shown on Home and read by the personal MCP; it
creates no task.

The synthetic mail canary proves Mail Hero delivery through Todofy processing, not source forwarding, Email Routing
or MIME receipt. It creates no task/report/real summary and stays outside business counters. Source durable acceptance,
model success, provider mail acceptance and actual inbox delivery remain distinct.

Current UI, storage/job details and quotas are owned by [Home docs](../dashboard/README.md), not copied here.

## Application detail

| Application | Authority and important boundary |
| --- | --- |
| Mail Hero | One-address ingress, private R2 mail, D1 lifecycle and DO alarms. Retries preserve frozen event bytes/identity/target. The assistant can search the archive and read one letter as plain text, nothing else. Native daily backup. |
| Todofy | Thin TS gateway and private TS DO, the ledger's only writer. Model Router calls, retained summaries and machine reports; no task creation. Daily D1 backups, the newest also in Dropbox through `BackupObjects` over JS RPC. |
| Tasks | Native task/planning store and PWA, bounded private APIs, TaskJobs scheduling and its own backup. |
| Links | Public/private short links and owner launcher. Anonymous resolve is one primary-key read, zero writes/logs, 302/no-store; no enumeration. Independent backup Alarm. |
| Watch | SQLite DO and private evidence R2, no model judgment. Stored rendered/text/screenshot evidence goes to the assistant. 自动化 lists its changes and tells the owner. |
| Mailsort | Existing Gmail grant, own labels/Inbox only, one maintained prompt through Router. No mark-read/send/delete. Bounded recent intake, modes/write ledger and independent backups. |
| Recall | Multi-device extension intake, visit/index state and retained text/screenshots. Files leave Cloudflare only after confirmed Dropbox archive. Machine tokens are route-scoped digests. |
| Books | The owner's PDFs as books that turn pages: shelf, places, marks and reading time in one SQLite DO, the files and their converted text in two private buckets. A converter on the VPS asks for work with its own token; nothing calls it. Deleted books come back for 30 days. Titles and words stay out of logs and of Home. |
| Memory | What an assistant should know about the owner for months, whichever assistant it is: short memories with every version and who wrote it, in one SQLite DO with its own search. The assistant reads and writes through two tools of Personal MCP and tidies through three more, each of which the owner can undo; a scheduled run is handed the list with its start, and the owner edits on the page. No model call, no secrets; no program and no operations tool reaches it. Texts stay out of logs and of Home. |
| 自动化 (`flows`) | The small links between apps, so that no app holds code for another: checked-in definitions, a fixed list of proto methods over service bindings, runs and their steps in one SQLite DO. No text of a page or a model chooses an address, a destination or a branch; no step deletes, sends or operates. A step's input is stored before it is sent, and a step sent twice changes nothing twice. Runs are kept for 400 days. A task about a watched page holds the owner's name of it and a link, never its text. |
| Piano | The owner's scores for practising at an iPad: shelf, passages, pencil lines and practice counts in one SQLite DO, the files in a private bucket. Every device keeps a whole copy and plays without a network; a change names what it makes, so sending it twice changes nothing. Deleted pieces come back for 30 days. Titles and notes stay out of logs and of Home. |
| 程序入口 (`api`) | What the owner does on a page, for programs: the methods of every app that declares it, called over service bindings with the app's own checks. Holds each program's key as a digest, what it may do and a record of its calls without their content; no app's data or rules. Its few addresses outside Access answer to a key alone. |
| Money | The owner's ledger in one SQLite DO, handed over by the assistant through Personal MCP a range of days at a time and kept only when the source's totals agree. Fetches nothing; Home sees states and backup times, no number about money. Own daily backup. |
| Storage | Shared HTTP object access to a separate Dropbox App folder. Application credentials select a fixed namespace; content streams and conditional writes preserve independent consumers. Dropbox authorization belongs only to Storage. Existing Recall archives remain independent. Objects leave only through a deletion manifest, by rule and only in a namespace under rolling retention (Storage's own plan or the owning app's; no Home approval), into a 14-day namespace trash; never by age. Apps keep the second copy of their newest backup there through the create-only `BackupObjects` binding, each in the namespace its props name, which starts at tier A. |
| Model Router | Unified model API, supplier connections, the owner's caps for each caller and supplier and when a budget cycle starts, usage/estimates, D1 metadata and retained private R2 bodies. Apps retain their prompts, their own run budgets and workflows. |
| Personal MCP | Work continuation, private app tools and event subscriptions in one DO. Bounded references/deliveries, no source-content database or server model. A scheduled run's start carries the memory's list, and goes on without it when the memory does not answer. Callback acceptance is not the assistant's completion. One assistant is in charge at a time, and [any of them can take over](../personal-mcp/docs/assistant-switch.md). |
| Newsletter | Independent persistent VPS workflow, own SQLite and frozen send ledger; copies go to the owner's notes. Models through Router, external legacy engine proto remains locked. |
| Newsletter console | Read-only Worker/UI over the engine's owner-authenticated bounded listener; no storage or execution controls. |
| Codex gateway | The subscription login on the VPS, reached by the Router with its own Access identity. Structured inference with an optional web search; no API key, model fallback, shell or other tools, and no retry of a turn. |
| Platform | Typed status API of the VPS services (what runs, from which commit, built and started for which release). It changes no cluster object; [Flux](../platform/flux/README.md) applies releases. |
| KV store | Shared VPS SQLite key-value, content-addressed blob and FTS5 service. Each Bearer token maps to one namespace; the public listener checks its own Access service token first, the in-cluster one serves jobs. Create-only deduplicated backups through Storage (`kv-copies`). |
| Traces | The spans the VPS services send (the Workers' export is [still off](../traces/README.md#how-a-span-gets-here)), kept in one SQLite DO for two weeks and as one archived file a day for a year. An allow-list keeps names, times, states and opaque IDs, never a URL, a query or content. No caller waits for it. |
| Fleet | Read-only owner view of bounded signed observations, histories and release provenance; never proxies deployment commands. |

Application READMEs link the actual contracts, security rules, backup/restore and verification records.

## Application boundaries

Follow these constraints when working in an application. The [agent index](../AGENTS.md) links each application's
instructions. Run application commands from its own directory. Keep configuration in its owning files.

- [Mail Hero](../mail-hero/docs/cloudflare-setup.md) and [Home](#home) share the bounded-read, synthetic-data and
  privacy requirements. Never clear pending deliveries to free space. Verify [Todofy's gateway](../todofy/docs/gateway-contract.md)
  and [delivery](../todofy/docs/ci-cd.md) separately from takeover. Follow the [development notes](../todofy/docs/dev-notes.md).
- [Home](../dashboard/docs/design.md) reads no other app's code or storage. Keep status, refresh and drift calls within
  the [budgets](../dashboard/docs/limits.md). See the [current views](../dashboard/docs/design-v2.md) and
  [setup](../dashboard/docs/setup.md).
- [Links](../links/docs/design.md) redirects anonymous visitors with one indexed read and no writes or key/target
  logging. [Watch](../watch/docs/design.md) checks every redirect, tests against synthetic sites and makes no task:
  自动化 reads its changes and does.
- [Mailsort](../mailsort/docs/design.md) uses only the closed Gmail operation list in `gmail.ts`. It never marks
  mail read or deletes mail. An explicitly authorized one-time classification setup may remove old self-owned
  labels. Only the owner writes Gmail authorization locally. Deploy leaves it alone. Use synthetic messages and
  loopback substitutes and keep content out of logs.
- [Recall](../recall/docs/design.md) uses synthetic pages. Never log titles, page text or URLs. Each of the three
  machine routes has its own token digest. The owner generates tokens in settings and sees each once. Recall
  only adds to its Dropbox archive and owns the layout and change feed in `recall-archive-v1`. Evict bodies and
  screenshots from Cloudflare only outside the retention window and after the archive confirms them.
- [Model Router](../model-router/docs/design.md) owns the supplier protocols with its execution layer. Clients use the
  root proto. Keep one shared key per API provider (Claude, Gemini and OpenAI) in Router secrets, off GitHub, clients
  and VPS. Preserve the VPS subscription login for Codex and the binding for Workers AI. See
  [deployment](../model-router/docs/deployment.md).
- The [website](../website/docs/architecture.md) serves visitors only static content. Keep content out of Git and
  preserve the [release identity, gates, verification and rollback](../website/docs/release.md).
- [Newsletter](../newsletter/README.md) is the sole daily brief. Brief retired on 2026-10-28 and its source collection
  moved into Newsletter's researcher. Keep the engine's own VPS image, state directory and drain. Repository Actions
  publish `ghcr.io/ziyixi/todofy-newsletter`. Deploy verifies the digest for Flux. Check upgrade and delivery separately.
  Do not add monorepo Write access to the former package.
- [Storage](../storage/README.md) alone holds Dropbox authorization. Clients have only their own namespace permissions.
  Preserve existing files and the independent Recall archive. A VPS cache cannot confirm remote durability.
  A deletion needs a manifest and 14 days in that namespace's trash. Age alone never authorizes deletion.

The owner's 2026-12-14 decision supersedes the narrower December 10 and 13 lists. `BACKUP_ROLLING_RETENTION` covers
every public second copy, `kv-copies`, `vps-copies` and `code-copies`. Storage writes the manifest for standard layouts.
Keep the seven newest complete backups and the monthly drill's proven version. Only older versions beyond the two-day
grace are eligible. For code backups keep every file that any retained run manifest references. Mail Hero and KV store
write their own manifests with the same retention and checks. For backups in an application's own namespace, the owner
must enable cleanup there in Storage first. Then the application can list only files in the backup pointer's directory
under the same rules. Other namespaces stay untouched. Cleanup needs no per-batch approval. Only the owner in Home can
initiate `restore_trash`.

## Operations and API boundaries

- Personal MCP has separate Access audiences for `/ops` and `/ops-owner`. Their tokens cannot substitute for one another.
  Both forward only to Home's `OpsAgentApi`. Home calls each app's own Ops entrypoint through same-account service
  bindings. Keep the default fetch, email and scheduled paths unchanged and add no public Ops HTTP route. Home starts
  no operation on VPS apps.
- Home handles each error by its card ([its design](../dashboard/docs/design.md#11-incident-inbox)): it waits, starts the
  T1 operation the card names, or hands the item to the repair run. The owner or listed Access service tokens can use
  `/ops`, where that run takes Home's tickets and reports each. It starts no operation and decides nothing for the
  owner. Guarded code is merged once another Claude reviewed it independently and every check is green
  ([Repairs without the owner](ci-cd.md#repairs-without-the-owner)). Who may log in, what a key may do, the repair
  system's own brakes, budgets and deleting data need the owner's yes. The owner may stop all of it with the agent mode.
- `/ops-owner` requires the owner. It answers items and accepts only tightening commands. A yes to wider access or to
  deleting data is given on Home alone, with the passkey.
- Bound the response and omit business content. Shedding expires automatically and leaves intake, parsing, delivery,
  retries and processing running. A pause that stops delivery, processing, checks or collection requires T2 and an
  expiry within the declared `app.toml` maximum. End it when its expiry is at or before the application's clock.
  Mode changes stay within deployment limits. Canaries create no tasks, summaries, reminders or real metrics.
  Todofy calls the current mail model through Router and records a synthetic result.
- Newsletter keeps its external `ziyixi-protos`, wire JSON and machine HTTP model. Its internal drain API uses its
  versioned JSON contract. Repository membership grants no permission to rewrite the runtime or migrate every API.
  The independent console listener answers only the root proto's
  [read-only owner API](../contracts/newsletter-ui-v1/README.md).
- The [previous UI compatibility window](history.md#owner-api-compatibility) closed on 2026-12-11. Keep any future
  compatibility replies until the agreed end and tell stale clients to refresh.

## Website

Visitors receive static assets; no visitor path calls Notion. The [relay](../website-relay/README.md) owns the daily clock and Home's manual sync
request. GitHub reads a complete validated snapshot and publishes only when identity changes. The workflow has no
second schedule or Notion button/writeback requirement.

A prepared snapshot is an explicit Bazel input. Publication preserves the green-source gate, content checks,
artifact/browser/live route identity, Deployment records and rollback. Content/media never enter Git. Code identity
follows the source/build closure, independently of unrelated application commits.

The committed config owns the complete Custom Domain set; `www` is canonical and the apex serves the same static
site. The dedicated certificate boundary is explained in [Website architecture](../website/docs/architecture.md).
Root MX/TXT/DKIM remain outside unrelated website changes.

## Configuration and deployment ownership

`config/cloud.toml` is the public deployment profile; `config/resources.toml` records actual identities. Generators
materialize declared public fields only. Each committed Wrangler file is the sole Worker production source; wrappers
inject private values, operational switches and source identity. Provider model keys stay only in Router.

OpenTofu owns its declared Access/storage/IdP/Email Routing/Platform Tunnel resources. Wrangler owns Worker code and
routes. External tunnels/DNS and the root mailbox stay outside that scope. [Rebuild](rebuild.md) separates necessary
account/OAuth/bootstrap steps from ordinary push-to-publish operation; [verification](rebuild-verification.md) marks
existing-environment versus unperformed fresh-account/history-restore exercises.

K3s workloads use independent image digests, standard manifests and namespace-scoped permissions. A
[workload admission policy](../platform/k3s/admission/README.md) holds every Pod and Pod template in the platform
namespace to one least-privilege baseline (non-root, no privilege, no host namespaces, listed volumes and host files
only), failing closed. The observer uses
bounded read-only metadata; an in-cluster observer stopping cannot independently diagnose a lost node. Unreadable
state remains unknown. Runtime allowlists and physical provenance remain separate from business delivery success.

Nothing outside calls into the cluster to release. Deploy pushes a service's manifests, with its image digest and
commit filled in, as an attested artifact; [Flux](../platform/flux/README.md) in the cluster takes only what Deploy on
`main` attested, applies it as an identity limited to its namespace, and puts drift back by itself. Deploy waits for
physical evidence (the running Pod's digest and its process's own commit and request) before it records success. Actions
holds no SSH key. Secrets, PVCs, ledgers, pauses and existing resource identities are preserved. The host itself changes
in two ways: the one-time install, in an owner session, and K3s's own upgrade Job, the only workload that holds the
host, in a namespace whose policy admits nothing else ([K3s](../platform/flux/README.md#k3s)).

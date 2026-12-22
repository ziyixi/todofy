# Service boundaries

One repository manages Cloudflare applications, a static website, browser extensions and the VPS's k3s workloads.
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
  Todofy -->|machine reports| Newsletter
  Watch -->|create-only notification| Tasks
  Gmail <-->|own labels and Inbox only| Mailsort
  Browser[Chrome / Orion extension] --> Recall
  Recall -->|confirmed archive| Dropbox
  Todofy --> Router[Model Router]
  Mailsort --> Router
  Newsletter --> Router
  Router --> OpenAI[OpenAI API]
  Router --> Claude[Claude API]
  Router --> Gemini[Gemini API]
  Router --> WorkersAI[Workers AI]
  Router --> Codex[Subscribed Codex gateway on VPS]
  Assistant[Personal assistant, any vendor] <-->|OAuth MCP| MCP[Personal MCP]
  MCP -->|private app APIs| Tasks
  MCP --> Recall
  MCP --> Watch
  MCP -->|days of the ledger| Money[Money]
  MCP --> Home
  Notion -->|validated content snapshot| Website[Static website]
  Relay[Website relay] -->|daily / owner dispatch| Actions[GitHub Actions]
  Actions -->|typed release API| Platform[Platform runtime]
  Platform --> Newsletter
  Observer[Observer] -->|bounded signed report| Fleet
  Fleet -->|status projections| Home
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
| `packages/` | Shared auth, the owner-app front door with its Status responses and metered Durable Object store, planning UI, dates, model clients, backup copies and the ops run ledger, compiled into actual users |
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

Fleet's owner API is read-only. Machine interfaces have their own narrow authentication; they never inherit owner
permissions implicitly. Personal MCP uses the official managed-OAuth MCP handler and native private app clients.
Platform accepts frozen typed workload/image/release identities, not commands, YAML, arbitrary paths or URLs.
Beside releases it accepts only Home-signed, single-use requests for a closed list of operation ids with bounded
parameters (`platform.ops.v1`), under its own credential; each one calls the application's own internal route.

Golden bytes and legacy fixtures prove compatibility with persisted events and restored data; they are not obsolete
because routes moved to proto. The [dated old-client windows](history.md#owner-api-compatibility) closed on 2026-12-11. Historical
column/event/resource identities remain stable even when their display or current owner changes.

## Tasks and planning

Tasks owns task/project/label/filter content, history, planning facts/dependencies, Plan, Goals, Focus, timers and GTD.
Its desktop PWA reads generated APIs and bounded pages, with details loaded on demand. It has no bidirectional
Todoist writes; the old account is a migration source.

Todofy keeps mail/summary data. Tasks reads its private Mail entry and creates a task only on explicit conversion.
Watch uses create-only TaskInbox with its own source identity. Personal MCP uses its declared generic
Tasks API access. A drag into a day changes the execution queue, not the real due date or Deadline.

Planning components/date rules are packages, not services. The [Tasks design](../tasks/docs/design.md),
[import](../tasks/docs/import.md) and [backup](../tasks/docs/backup.md) own task semantics and recovery.

## Home

Home is a launcher and content-free operations view, not a second administrator of app storage. It uses registered
Ops/service bindings, fixed public probes, bounded platform metadata and, with an optional read-only token, the latest
conclusions of an allowlist of this repository's workflows on `main` (ids, codes and times only). HomeState performs
scheduled observation, canary/digest, usage and drift work; the edge Worker forwards pre-encoded views with the existing
caching rules.
Home may forward an operation of the catalog to its app, as its guardrails accept it (the ops agent's T1 run, the
owner's approval or command): a Cloudflare app's through that app's Ops entrypoint, a VPS app's (Newsletter's) through
the deployment daemon's signed `platform.ops.v1` method, whose key HomeState holds and no backup does. The app performs
the operation itself, and Home keeps only the run's codes, numbers and ids, never business content.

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
| Mail Hero | One-address ingress, private R2 mail, D1 lifecycle and DO alarms. Retries preserve frozen event bytes/identity/target. Native daily backup; no VPS collector. |
| Todofy | Thin TS gateway and private TS DO, the ledger's only writer. Model Router calls, retained summaries and machine reports; no task creation. Daily D1 backups, the newest also in Dropbox through `BackupObjects` over JS RPC. |
| Tasks | Native task/planning store and PWA, bounded private APIs, TaskJobs scheduling and its own backup. |
| Links | Public/private short links and owner launcher. Anonymous resolve is one primary-key read, zero writes/logs, 302/no-store; no enumeration. Independent backup Alarm. |
| Watch | SQLite DO and private evidence R2, no model judgment. Stored rendered/text/screenshot evidence goes to the assistant. Notifications contain only permitted metadata, never watched text/URL. |
| Mailsort | Existing Gmail grant, own labels/Inbox only, one maintained prompt through Router. No mark-read/send/delete. Bounded recent intake, modes/write ledger and independent backups. |
| Recall | Multi-device extension intake, visit/index state and retained text/screenshots. Files leave Cloudflare only after confirmed Dropbox archive. Machine tokens are route-scoped digests. |
| Money | The owner's ledger in one SQLite DO, handed over by the assistant through Personal MCP a range of days at a time and kept only when the source's totals agree. Fetches nothing; Home sees states and backup times, no number about money. Own daily backup. |
| Storage | Shared HTTP object access to a separate Dropbox App folder. Application credentials select a fixed namespace; content streams and conditional writes preserve independent consumers. Dropbox authorization belongs only to Storage. Existing Recall archives remain independent. Objects leave only through a deletion manifest, by rule and only in a namespace under rolling retention (Storage's own plan or the owning app's; no Home approval), into a 14-day namespace trash; never by age. Apps keep the second copy of their newest backup there through the create-only `BackupObjects` binding, each in the namespace its props name, which starts at tier A. |
| Model Router | Unified model API, supplier connections, usage/estimates, D1 metadata and retained private R2 bodies. Apps retain their prompts, budgets and workflows. |
| Personal MCP | Work continuation, private app tools and event subscriptions in one DO. Bounded references/deliveries, no source-content database or server model. Callback acceptance is not the assistant's completion. One assistant is in charge at a time, and [any of them can take over](../personal-mcp/docs/assistant-switch.md). |
| Newsletter | Independent persistent VPS workflow, own SQLite and frozen send ledger; Notion is async backup. Models through Router, external legacy engine proto remains locked. |
| Newsletter console | Read-only Worker/UI over the engine's owner-authenticated bounded listener; no storage or execution controls. |
| Platform | Typed k3s release/status daemon with persistent release checkpoints, namespace/image allowlists and held releases that continue by themselves after the retry time `platform/intent.toml` declares (or at once on an explicit resume); a separate signed, whitelisted operations method for the VPS applications. |
| KV store | Shared VPS SQLite key-value, content-addressed blob and FTS5 service. Each Bearer token maps to one namespace; the public listener checks its own Access service token first, the in-cluster one serves jobs. Create-only deduplicated backups through Storage (`kv-copies`). |
| Fleet | Read-only owner view of bounded signed observations, histories and release provenance; never proxies deployment commands. |

Application READMEs link the actual contracts, security rules, backup/restore and verification records.

## Website

Visitors receive static assets; no visitor path calls Notion. The relay owns the daily clock and Home's manual sync
request. GitHub reads a complete validated snapshot and publishes only when identity changes. The workflow has no
second schedule or Notion button/writeback requirement.

A prepared snapshot is an explicit Bazel input. Publication preserves the green-source gate, content checks,
artifact/browser/live route identity, Deployment records and rollback. Content/media never enter Git. Code identity
follows the source/build closure, independently of unrelated application commits.

The committed config owns the complete Custom Domain set; `www` is canonical and the apex serves the same static
site. The dedicated certificate boundary is explained in [Website architecture](../website/docs/architecture.md).
The retired apex Worker does not return. Root MX/TXT/DKIM remain outside unrelated website changes.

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

Actions holds no SSH key or Kubernetes admin credential. It invokes the bounded daemon API, waits for ready and fresh
physical evidence, and records actual success. Repair uses the accepted release, etag/plan fingerprint and a separate
drain transaction; a clean check does not restart Pods. Secrets, PVCs, ledgers, pauses and existing resource identities
are preserved. Host-entry recovery uses the reviewed bootstrap flow in an owner session, not a general remote command
API. Host changes otherwise come from GitHub through fixed file protocols. A release may change the connector's build
([connector-upgrade-v1](../contracts/connector-upgrade-v1/README.md)): the daemon may only ask for its image's pinned
build in a directory it owns; root's helper on the host decides (monotonic versions, an attempt budget, its own health
gate), and keeps the build only after the release's own polls came through it. The host converge (connector layout,
pinned K3s and connector, the upgrade helper and the host agent) has the same shape
([host-converge-v1](../contracts/host-converge-v1/README.md)): after a platform release Deploy has the daemon store
the intent CI signed (`SetHostIntent`) and, on an armed host with its releases settled, the daemon carries it with its
token and the bundle it fetched by digest into a directory it owns (`StartHostConverge`), holding releases until
root's agent answers or a deadline passes; it never interprets the token, and root's agent checks the token, the
bundle and its own floor before converging. Private administration's `host-arm` operation arms a host from GitHub
once, or repairs a locked one. The daemon reads root's answers through a read-only mount and reports them in its node
status's host view; the observer reads the same status for Fleet.

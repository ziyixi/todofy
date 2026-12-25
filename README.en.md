# Personal Cloud

An integrated personal cloud running on **Cloudflare** and a single **VPS (k3s)** — combining task planning, mail workflows, browsing archives, web monitoring, a daily newsletter, reading and piano practice, a money flow chart, a static website, AI agent tools, and self-checking operations in one Bazel monorepo.

[简体中文](README.md) · [Architecture](docs/architecture.md) · [Documentation guide](docs/README.md) · [Repository rules](AGENTS.md) · [Deploy and rebuild](docs/rebuild.md)

---

## Architecture at a glance

Each application owns its own storage, auth boundary, and release lifecycle. Apps never import each other's source code: cross-app traffic goes through typed Protobuf contracts, frozen event schemas, or same-account service bindings. **Model Router** owns all LLM provider credentials and monthly budgets, **Storage** owns isolated Dropbox object access and restore drills, and **Home** / **Fleet** observe actual runtime state.

```mermaid
flowchart TB
  subgraph Entry["Entrypoints"]
    Web["Web UI / PWA"]
    Mac["Tasks Native Mac App"]
    Ext["Chrome / Orion Extension"]
    Agent["Personal assistant (replaceable: Claude Duet, ChatGPT Dot, ...)"]
    Prog["Scripts & Coding Agents"]
  end

  subgraph Edge["Cloudflare Everyday Apps (Workers / DO / D1 / R2)"]
    Tasks["Tasks (Goals · Plan · Focus · GTD)"]
    Mail["Mail Hero → Todofy / Mailsort"]
    Knowledge["Recall (Browsing) · Watch (Change Inbox)"]
    Life["Books (Shelf) · Piano (Practice) · Money (Flow Chart)"]
    Public["Website (Static) · Links (Shortener) · UI Kit Site"]
    NewsUI["Newsletter Console (Read-Only)"]
  end

  subgraph Control["Control Plane & Shared Services (Cloudflare)"]
    MCP["Personal MCP (Tools + Separate Ops Connections)"]
    Home["Home (Health · Usage · Canary · Repairs)"]
    Fleet["Fleet (Read-Only VPS / k3s Telemetry)"]
    API["Program Entry (One Key per Program)"]
    Traces["Traces (Request Timelines)"]
    Router["Model Router (Inference Gateway & Budgets)"]
    Storage["Storage (Dropbox Namespaces · Second Copies · Drills)"]
  end

  subgraph VPS["VPS k3s Layer (SSH-Free, Released by Flux)"]
    Platform["Platform Daemon + Observer + Backup"]
    Newsletter["Newsletter Engine (Daily Briefing)"]
    Codex["Codex Gateway (Subscribed Structured Inference)"]
    KV["KV Store (Shared KV · Blobs · Full-Text Search)"]
    Convert["Books Convert (PDF to Reflowable Book)"]
  end

  subgraph External["External Services"]
    LLM["OpenAI / Claude / Gemini / Workers AI"]
    Cloud["Gmail · Notion · Dropbox"]
  end

  Web --> Edge
  Web --> Home
  Web --> Fleet
  Mac --> Tasks
  Ext --> Knowledge
  Agent -->|OAuth MCP| MCP
  Prog -->|HTTPS / MCP| API

  Mail -->|Mail API| Tasks
  Knowledge -->|Automation makes tasks of page changes| Tasks
  MCP --> Tasks
  MCP --> Mail
  MCP --> Knowledge
  MCP --> Life
  MCP --> Home
  API --> Edge

  Edge --> Router
  Edge --> Storage
  Newsletter --> Router
  Router --> LLM
  Router --> Codex
  Mail --> Cloud
  Knowledge --> Cloud
  Public --> Cloud
  Storage --> Cloud

  NewsUI -->|Read-only tunnel| Newsletter
  Convert -->|Asks for books to convert| Life
  Platform --> Newsletter
  Platform --> Codex
  Platform --> KV
  Platform --> Convert
  KV -->|Create-only deduplicated backups| Storage
  Platform -->|HMAC report| Fleet
  Fleet --> Home
  Traces --> Home
  Home -->|Ops service bindings| Edge
```

Key boundaries (full details in [docs/architecture.md](docs/architecture.md)):

- **Strict service isolation**: Apps never import each other or read each other's D1/R2 databases. Shared code lives only in `proto/`, `contracts/`, `packages/` (runtime), and `tools/` (build, test, deploy).
- **Single model and backup gates**: Provider API keys live solely in `model-router` (monthly spend ceilings proved by a Lean contract); second backup copies and monthly restore drills flow through `storage`.
- **Zero-trust & SSH-free releases**: Owner UIs sit behind Cloudflare Access + `@ziyixi/edge-auth`. GitHub Actions holds no SSH key or static cluster admin credential — Flux on the VPS pulls each release that this repository's `main` signed, with immutable image digests.
- **Machine-checked invariants**: Cross-system rules are proved in Lean 4 and replayed as test fixtures; repository rules are registered in [tools/rules/rules.toml](tools/rules/rules.toml) and enforced in CI.

---

## How it works day to day

1. **Planning & execution ([Tasks](tasks/README.md))**
   - Connect Goals to tasks, schedule the week in Plan, work with timers in Focus, and review completion/time in GTD across both the desktop/mobile PWA and the native macOS SwiftUI app (with WidgetKit and Sparkle updates, kept in machine-checked parity with the web app).
2. **Mail & information streams**
   - **Mail**: [Mail Hero](mail-hero/README.md) receives forwarded mail on a dedicated subdomain and delivers frozen webhooks to [Todofy](todofy/README.md) for summaries and daily reports. Summaries show up in Tasks' Mail view where you choose whether to turn them into tasks. [Mailsort](mailsort/README.md) independently sorts Gmail into P1–P4 reading queues without marking read or deleting.
   - **Daily briefing**: [Newsletter](newsletter/README.md) researches, reviews, and emails a daily briefing from the VPS; [Newsletter Console](newsletter-console/README.md) provides a read-only view of editions, source funnels, model spend, and backup status.
   - **Browsing & monitoring**: [Recall](recall/README.md) captures browsing timelines, full-text search, and screenshots via Chrome and Orion extensions, moving hot blobs out of R2 only after confirmed Dropbox archiving. [Watch](watch/README.md) deterministically monitors pages, feeds, and JSON endpoints, storing evidence for review; Automation turns the changes worth a look into tasks that hold no page text.
   - **Reading, practice & money**: [Books](books/README.md) turns PDFs into reflowable books with marks and one reading place across devices; [Piano](piano/README.md) shows scores on an iPad with page turns and passage loops, offline too; [Money](money/README.md) takes in the ledger once a day and, once the totals agree, draws where the money went.
   - **Publishing & launcher**: [Website](website/README.md) exports a purely static personal site from Notion; [Links](links/README.md) runs a zero-write, anti-enumeration short link redirector and owner launcher.
3. **AI agents ([Personal MCP](personal-mcp/README.md))**
   - Managed OAuth MCP connects the personal assistant, which can be [changed at any time](personal-mcp/docs/assistant-switch.md), to Tasks, Mail, Recall, Watch, and work-continuation memory. Dedicated operations connections with separate Access audiences let a repair run take Home's tickets and let the owner ask about the inbox and decide, each within Home's guardrails.
   - [Memory](memory/README.md) keeps the facts, preferences, decisions and standing arrangements an assistant should know for months. Each can be looked up and corrected, and they stay here when the assistant changes.
   - [Automation](flows/README.md) links the apps in small steps, such as a paper's link that becomes a book, a three-sentence summary and a reading task. Each flow is drawn on its page and runs by itself, and every run can be looked up.
   - [Program entry](api/README.md) lets scripts and coding agents call the same app interfaces over HTTPS or MCP: one key per program, which can use only the methods it was given.
4. **Control plane, budgets & resilience**
   - [Home](dashboard/README.md) polls app Ops entrypoints, Cloudflare usage, GitHub Actions and synthetic mail canaries, handles each error as its card says, and gates sensitive actions behind WebAuthn passkeys. [Fleet](fleet/README.md) renders read-only VPS/k3s health and release provenance. [Traces](traces/README.md) records which services each request went through and how long each step took (only the VPS services report so far). [Model Router](model-router/README.md) and [Storage](storage/README.md) centralize inference accounting and off-account backups/drills.

---

## Applications

All public applications declared via `<app>/app.toml` (see [docs/service-catalog.md](docs/service-catalog.md) for status bindings, operations, and platform capability coverage):

| Application | Role | Runs on |
| --- | --- | --- |
| [tasks](tasks/README.md) | Personal tasks, Plan, Focus, Goals, GTD (Web PWA + native Mac app) | Cloudflare |
| [mail-hero](mail-hero/README.md) | Dedicated mail ingress, R2/D1 archive, and frozen webhook delivery | Cloudflare |
| [todofy](todofy/README.md) | Mail summarization, daily reports, and private Mail API (TS gateway + TS Durable Object core) | Cloudflare |
| [mailsort](mailsort/README.md) | Gmail reading-queue classification (P1–P4) and archiving | Cloudflare |
| [recall](recall/README.md) | Browsing timeline, full-text search, extensions, and Dropbox archive | Cloudflare |
| [watch](watch/README.md) | Deterministic webpage, feed, and JSON change inbox | Cloudflare |
| [books](books/README.md) | PDFs as reflowable books: shelf, page turns, marks, one place across devices | Cloudflare |
| [books-convert](books-convert/README.md) | Converts uploaded PDFs into reflowable books | VPS (k3s) |
| [piano](piano/README.md) | Score reading and piano practice: page turns, passage loops, pencil marks, offline | Cloudflare |
| [money](money/README.md) | Money flow chart from a ledger reconciled once a day | Cloudflare |
| [newsletter](newsletter/README.md) | Daily briefing research, editorial review, and delivery engine | VPS (k3s) |
| [newsletter-console](newsletter-console/README.md) | Read-only owner console for Newsletter editions, runs, and spend | Cloudflare |
| [website](website/README.md) | Static personal site built from Notion snapshots | Cloudflare |
| [website-relay](website-relay/README.md) | Checks the site's Notion content daily or on request and asks for a release | Cloudflare |
| [links](links/README.md) | Zero-write short link redirector and owner launcher | Cloudflare |
| [flows](flows/README.md) | Small flows between the apps, drawn step by step, with every run on record | Cloudflare |
| [api](api/README.md) | Program entry: apps' own methods for scripts and coding agents, one key per program | Cloudflare |
| [memory](memory/README.md) | Long-term memory of the owner's assistants: facts, preferences, decisions, arrangements | Cloudflare |
| [personal-mcp](personal-mcp/README.md) | Managed OAuth MCP server, work memory, and operations connections | Cloudflare |
| [dashboard](dashboard/README.md) | Home control plane: health checks, usage, canaries, error handling | Cloudflare |
| [fleet](fleet/README.md) | Read-only VPS, k3s workload, host metrics, and release provenance view | Cloudflare |
| [model-router](model-router/README.md) | Unified model inference gateway, request logs, playground, and monthly caps | Cloudflare |
| [storage](storage/README.md) | Application-isolated Dropbox object gateway, second copies, and restore drills | Cloudflare |
| [traces](traces/README.md) | Request timelines across services, two weeks live and a year archived by day | Cloudflare |
| [platform](platform/README.md) | Flux manifests, status API, observer, and VPS backup jobs | VPS (k3s) |
| [kv-store](kv-store/README.md) | Shared VPS key-value, content-addressed blob, and full-text search store | VPS (k3s) |
| [codex-gateway](codex-gateway/README.md) | Sandboxed VPS Codex structured inference service | VPS (k3s) |
| [ui](ui/README.md) | Design system showcase for `@ziyixi/ui-tokens` and `@ziyixi/ui-kit` | Cloudflare |

---

## Repository layout

| Path | Responsibility | Start here |
| --- | --- | --- |
| `<app>/` | Self-contained app exposing `//<app>`, `//<app>:check`, `:config`, `:release`, and `app.toml` | [Service catalog](docs/service-catalog.md) |
| `proto/` | Single Buf v2 IDL module and custom Wire JSON profile generating TS, Python, Go, Swift, and JSON Schema | [proto/README.md](proto/README.md) |
| `contracts/` | Cross-app semantics, frozen compatibility fixtures, and Lean 4 formal contracts | [contracts/README.md](contracts/README.md) |
| `packages/` | Shared runtime packages (`edge-auth`, `backup-kit`, `ops-kit`, `worker-kit`, `model-router-client`, `ai-kit`, `ui-tokens`, `ui-kit`, `ui-dom`, `ui-charts`, `ui-shell`, `offline-shell`, etc.) | [UI kit](packages/ui-kit/README.md) · [edge-auth](packages/edge-auth/SPEC.md) · [offline shell](packages/offline-shell/README.md) |
| `infra/` | OpenTofu declarations for Cloudflare Access, D1, R2, and Tunnels with encrypted remote state | [infra/README.md](infra/README.md) |
| `config/` | Public cloud profile (`cloud.toml`) and generated resource IDs (`resources.toml`); no secrets | [config/cloud.toml](config/cloud.toml) |
| `tools/` | Bazel macros, service-catalog and config generators, `new_app.py`, machine-checked rules, and restore drills | [rules.toml](tools/rules/rules.toml) · [Bazel](docs/bazel.md) |
| `skills/` | Project-agnostic reusable agent skills (`SKILL.md`, standalone scripts, and unit tests) | [skills/README.md](skills/README.md) |
| `docs/` | Architecture, CI/CD, dependency policy, weekly doc upkeep, rebuild guide, and history archives | [Docs guide](docs/README.md) |
| `handoff/` | What stays open after a merge (`HANDOFF.md` documents the process) | [HANDOFF.md](HANDOFF.md) |
| `private/` | Private submodule mounted as `@private` (reuses parent toolchains/locks; public builds need no init) | [private/AGENTS.md](private/AGENTS.md) |

---

## Development

### 1. Environment setup

All external dependency versions and toolchains are pinned at the repository root and **fetched hermetically by Bazel** (Node, Python, Go, Lean 4, OpenTofu, Prettier, Ruff, Playwright Chromium, etc.; see [docs/dependencies.md](docs/dependencies.md)).

- **Install Bazelisk only** (it automatically uses the exact Bazel version from `.bazelversion`): builds, tests, formatting, code generation, service-catalog regeneration, scaffolding, and doc checks all run through `bazel` without relying on host-installed `node`, `pnpm`, `python3`, or `ruff`.
- If an IDE needs materialized generated proto files in the working tree, run `bazel run //proto:materialize` (optional local `node_modules`/venv setup is documented in [docs/dependencies.md](docs/dependencies.md)).

### 2. Common commands (all via Bazel)

```sh
# Build and check any application (same //app and //app:check pattern everywhere)
bazel build //tasks
bazel test //tasks:check

# Run Playwright Chromium accessibility & responsive UI checks (1440 / 390)
bazel test //ui/web:ui_check

# Verify a Lean 4 formal contract and its exported cases
bazel test //contracts/mail-events-v1:check

# Check living Markdown links, code fences, and AGENTS.md/CLAUDE.md index (rule DOCS)
bazel test //.github/scripts:docs_test

# Auto-format code with Bazel's locked Prettier, Ruff and Go formatter (accepts optional paths or --check)
bazel run //:format
bazel run //:format_ts -- tasks/worker/src/
bazel run //:format_py -- tools/format.py
bazel run //:format_go -- kv-store/go/

# Regenerate cloud configs, catalog, Deploy release jobs, and rebuild order after editing app.toml / config/*.toml
bazel run //tools/cloud-config:generate_cli
bazel run //tools/service-catalog:generate
bazel run //tools/service-catalog:rebuild_order_cli -- --write
bazel test //tools/service-catalog:check

# Materialize generated proto files, update JSON Schemas, and verify compatibility after editing proto/*.proto
bazel run //proto:materialize
bazel run //proto:write_schemas
bazel test //proto:check

# Scaffold a new owner application (uses Bazel's pinned Python, Prettier, and pnpm)
bazel run //tools:new_app -- <app-id> --name "App Name" --description "One-line summary" --domain work|mail|info|money|platform
```

For local Worker execution, use local bindings, `--local` D1, and each app's `.dev.vars` (never `--remote`); see each app's README or [todofy/docs/dev-notes.md](todofy/docs/dev-notes.md) for pinned local origin commands.

### 3. Standard workflow & release lifecycle

1. **Read first**: Start at the [AGENTS.md](AGENTS.md) index to locate the target app's `AGENTS.md`/`README.md`, then read [HANDOFF.md](HANDOFF.md) and relevant `handoff/*.md` files.
   - Multi-agent note: Codex and Antigravity read `AGENTS.md`; Claude Code reads the sibling `CLAUDE.md` (`@AGENTS.md`). Rules live only in `AGENTS.md`.
2. **Branch & pull request**: Create a branch and open a pull request at the first push (a draft until it is ready), whose description records work done, remaining checks, and evidence. Update affected docs alongside code (the weekly [docs/doc-upkeep.md](docs/doc-upkeep.md) run only catches drift).
3. **Check locally**: Run the affected Bazel checks. Every machine-enforced failure names its rule ID (e.g. `rule SIZE`, `rule DOCS`, `rule UI-KIT`), whose fix command lives in [tools/rules/rules.toml](tools/rules/rules.toml).
4. **PR, merge & automatic release**: Push early to run `CI gate` (branch CI never deploys). Only what stays open after the merge gets a note in `handoff/`. On `main`, `CI and deploy` builds only the units the Bazel graph marks affected, the `Deploy` workflow releases them from the desired state, and same-SHA `Personal cloud reconcile` verifies live state ([docs/ci-cd.md](docs/ci-cd.md)).

---

## Deploy and rebuild

Routine changes ship automatically when merged to `main`. To bootstrap the entire cloud on a fresh Cloudflare account and Ubuntu 24.04 VPS (full steps and verification scope in [docs/rebuild.md](docs/rebuild.md) and [infra/README.md](infra/README.md)):

1. Update [config/cloud.toml](config/cloud.toml) and a blank `config/resources.toml`, and prepare the out-of-repo private bootstrap JSON.
2. Run `tools/cloud-bootstrap/bootstrap.py` to initialize encrypted OpenTofu state, create Cloudflare resources, regenerate configs, and upload production secrets.
3. Push `main` and trigger a full release to publish Workers, container images, and the fixed `vps-bootstrap-<SHA>` bundle.
4. Run the one-time VPS installer, activate the first release, and verify zero drift via `Personal cloud reconcile`.

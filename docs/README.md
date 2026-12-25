# Documentation guide · 文档导航

Start with the [root README](../README.md) for services and development entry points.
The documents below have different jobs; keep one authoritative home for each fact.

| Need / 想做什么 | Read / 从这里开始 |
| --- | --- |
| Pick up active work / 接手工作 | [HANDOFF](../HANDOFF.md): the open pull requests, and the notes in [handoff/](../handoff/) on what stays open after a merge |
| Learn repository rules / 协作规则 | [AGENTS](../AGENTS.md), then the target app's instructions; [size limits for unattended runs](../.codex/README.md) |
| Reuse project-agnostic agent skills / 复用跨项目技能 | [skills](../skills/README.md): standalone `SKILL.md` guides, helper scripts and tests |
| Understand service and data boundaries / 理解边界 | [Architecture](architecture.md) |
| Find declared services / 查询服务声明 | [Service catalog](service-catalog.md) |
| Build a service, or test one while its dependencies fail / 新建服务与故障测试 | [Service kit](service-kit.md), and [service plugins](service-plugins.md) for features several services share |
| Change a Cloudflare owner API or cross-app contract / 修改接口 | [proto](../proto/README.md) and [contracts](../contracts/README.md); Newsletter's machine/control contracts stay in its app docs |
| Let programs use an app / 让程序能用一个应用 | [Programs](../tools/programs/README.md): one build file and three lines in app.toml, no code; [calling it](../api/README.md#call-an-app) |
| Let the assistant use an app / 给助理加一个应用的工具 | [An app's tools](../tools/assistant/README.md): a table in the app's own directory, no code |
| Change auth behavior / 修改鉴权 | [edge-auth SPEC](../packages/edge-auth/SPEC.md) |
| Make a page open at once, or work without a network / 网页打开快、断网也能用 | [Offline shell](../packages/offline-shell/README.md): the service worker, the answers it keeps and what the app adds |
| Check or release code / 检查与发布 | [Bazel](bazel.md), [CI/CD](ci-cd.md), then the application's runbook |
| Read what Home says, or defer background work / 看懂 Home 的状态 | [Dashboard state](dashboard-state.md) |
| Change a model or a prompt / 换模型或改提示词 | [Exams](../tools/evals/README.md): sit the feature's exam before and after |
| Keep documents current / 文档跟上代码 | [Doc upkeep](doc-upkeep.md): what the weekly run checks and fixes; [AGENTS](../AGENTS.md) indexes every agent's instructions |
| Upgrade dependencies / 依赖升级 | [Dependency upgrades](dependency-upgrades.md): what Renovate merges, what the scheduled runs do; [workspace dependencies](dependencies.md): the locks |
| Scheduled runs / 定时运行 | [Scheduled runs](scheduled-runs.md): the project's own runs, the record each keeps, the tools each may use, how a missed one is started again, and the weekly upkeep. Its parts: [rules audit](rules-audit.md): rule drift no check holds yet, and up to two rule candidates a week for the owner; [CI health](ci-health.md): flaky and near-limit tests, slow jobs; [branch hygiene](branch-hygiene.md): stalled agent pull requests, finished branches and retired workflows |
| Write a scheduled or long job / 写定时或长任务 | [Jobs](jobs.md): the declaration, the rules both platforms follow, what was compared, the order of the move |
| Change Cloudflare resources / 修改云资源 | [infra](../infra/README.md) |
| Recreate or recover the cloud / 重建与恢复 | [Rebuild](rebuild.md): current steps; [verification](rebuild-verification.md): tested scope and remaining exercises; [second backup copies](backup-second-copies.md): their layout and request estimate |
| Understand older layouts / 查迁移背景 | [History](history.md), including dated old-client compatibility |

## Where facts belong

- **README:** an introduction and useful links, not a deployment manifest or test ledger.
- **AGENTS:** mandatory collaboration, privacy, contract and release constraints; link implementation detail.
- **Pull request:** what a change does, what was checked and what is left; it is the record after the merge too.
- **HANDOFF:** a short static root; one `handoff/<slug>.md` for each thing that stays open after a merge, deleted when
  it is done; no release ledger, run IDs or Worker versions.
- **deploy-state branch:** what production runs, written only by the Deploy state workflow; desired state stays on
  `main` ([CI/CD](ci-cd.md#desired-and-observed-state)).
- **app.toml + Wrangler:** validated service declarations and committed Cloudflare configuration.
  The catalog references Wrangler hostnames/resources; it does not invent a parallel production configuration.
- **proto + contracts:** the IDL and wire profile, consumer semantics and frozen compatibility evidence.
- **App docs:** current operations and implementation. Each app's `<app>/docs/verification.md` says what was actually
  tested and when, as behavioural conclusions with at most one evidence link each, rather than in root `docs/`.
- **History:** superseded choices and migration context, clearly labelled so they cannot be mistaken for current behavior.

## Application runbooks

| Service | Development / Design | Operations / Verification |
| --- | --- | --- |
| Mail Hero | [README](../mail-hero/README.md), [AGENTS](../mail-hero/AGENTS.md) | [Setup and recovery](../mail-hero/docs/cloudflare-setup.md), [CI/CD](../mail-hero/docs/ci-cd.md), [backup](../mail-hero/docs/native-backup.md), [verification](../mail-hero/docs/verification-native.md) |
| Todofy | [Development notes](../todofy/docs/dev-notes.md), [gateway contract](../todofy/docs/gateway-contract.md), [Mail API](../todofy/docs/mail-api.md) | [Setup](../todofy/docs/cloudflare-setup.md), [CI/CD](../todofy/docs/ci-cd.md), [verification](../todofy/docs/verification.md) |
| Tasks | [README](../tasks/README.md), [design](../tasks/docs/design.md), [AGENTS](../tasks/AGENTS.md) | [Backup and restore](../tasks/docs/backup.md), [verification](../tasks/docs/verification.md) |
| Home | [Current views](../dashboard/docs/design-v2.md), [storage and jobs](../dashboard/docs/design.md) | [Setup](../dashboard/docs/setup.md), [limits](../dashboard/docs/limits.md), [backup](../dashboard/docs/backup.md), [verification](../dashboard/docs/verification.md) |
| Links | [Design](../links/docs/design.md), [AGENTS](../links/AGENTS.md) | [README](../links/README.md), [backup](../links/docs/backup.md) |
| Watch | [Design](../watch/docs/design.md), [AGENTS](../watch/AGENTS.md) | [README](../watch/README.md), [backup](../watch/docs/backup.md) |
| Mailsort | [Design](../mailsort/docs/design.md), [AGENTS](../mailsort/AGENTS.md) | [README](../mailsort/README.md), [backup](../mailsort/docs/backup.md), [verification](../mailsort/docs/verification.md) |
| Recall | [Design](../recall/docs/design.md), [AGENTS](../recall/AGENTS.md) | [README](../recall/README.md), [Mobile](../recall/docs/mobile.md), [verification](../recall/docs/verification.md) |
| Books | [Design](../books/docs/design.md), [AGENTS](../books/AGENTS.md) | [README](../books/README.md), [backup](../books/docs/backup.md); the [converter](../books-convert/README.md) on the VPS |
| 程序入口 | [Design](../api/docs/design.md), [AGENTS](../api/AGENTS.md) | [README](../api/README.md), [backup](../api/docs/backup.md) |
| Memory | [Design](../memory/docs/design.md), [how an assistant finds it](../memory/docs/experiment.md), [AGENTS](../memory/AGENTS.md) | [README](../memory/README.md), [backup](../memory/docs/backup.md) |
| Piano | [Design](../piano/docs/design.md), [AGENTS](../piano/AGENTS.md) | [README](../piano/README.md), [backup](../piano/docs/backup.md) |
| Money | [Design](../money/docs/design.md), [AGENTS](../money/AGENTS.md) | [README](../money/README.md), [backup](../money/docs/backup.md) |
| Model Router | [Design](../model-router/docs/design.md), [AGENTS](../model-router/AGENTS.md) | [Deployment](../model-router/docs/deployment.md), [backup](../model-router/docs/backup.md), [verification](../model-router/docs/verification.md) |
| Personal MCP | [README](../personal-mcp/README.md), [AGENTS](../personal-mcp/AGENTS.md) | [Connection](../personal-mcp/docs/connection.md), [changing the assistant](../personal-mcp/docs/assistant-switch.md), [backup](../personal-mcp/docs/backup.md), [verification](../personal-mcp/docs/verification.md) |
| Website | [Architecture](../website/docs/architecture.md) | [Release](../website/docs/release.md), [daily content sync](../website-relay/README.md), [hosting history](../website/docs/cutover.md), [verification](../website/docs/verification.md) |
| Newsletter | [README](../newsletter/README.md), [AGENTS](../newsletter/AGENTS.md) | Released by [Flux](../platform/flux/README.md); [maintenance](../newsletter/docs/maintenance.md) |
| Newsletter console | [README](../newsletter-console/README.md), [AGENTS](../newsletter-console/AGENTS.md) | Released with the Workers ([CI/CD](ci-cd.md)) |
| Fleet | [README](../fleet/README.md), [AGENTS](../fleet/AGENTS.md) | Released with the Workers ([CI/CD](ci-cd.md)) |
| Storage | [README](../storage/README.md), [AGENTS](../storage/AGENTS.md) | [Backup](../storage/docs/backup.md), [code backup](../storage/docs/code-backup.md), [restore drill](../storage/docs/restore-drill.md), [VPS backup](../storage/docs/vps-backup.md) |
| Traces | [README](../traces/README.md), [AGENTS](../traces/AGENTS.md) | [Storage, archive and backup](../traces/docs/storage.md) |
| Codex gateway | [README](../codex-gateway/README.md) | Released by [Flux](../platform/flux/README.md) |
| KV store | [README](../kv-store/README.md) | Released by [Flux](../platform/flux/README.md); backups and their second copy through [Storage](../storage/README.md) |
| Platform runtime | [README](../platform/README.md) | Status API; [Flux](../platform/flux/README.md) releases every VPS service |
| Component kit site | [README](../ui/README.md), [kit](../packages/ui-kit/README.md), [charts](../packages/ui-charts/README.md) | Released with the Workers ([CI/CD](ci-cd.md)) |

Adding or moving a document means updating its incoming links and this guide when relevant.
Do not archive an entire old design while parts still govern storage, recovery, authorization or a compatibility window.

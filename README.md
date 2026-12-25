# Personal Cloud · 个人云

一套运行在 **Cloudflare** 与单台 **VPS（k3s）** 上的一体化个人云系统，把日常任务规划、邮件处理、浏览归档、网页监视、每日简报、看书练琴、收支流向、个人网站、AI 代理入口与自愈运维放在同一个 Bazel Monorepo 中维护。

[English](README.en.md) · [系统架构](docs/architecture.md) · [文档导航](docs/README.md) · [协作规则](AGENTS.md) · [部署与重建](docs/rebuild.md)

---

## 系统架构一览

应用各自拥有独立的数据存储、权限边界与发布节奏，不直接导入其他应用的代码；跨应用通信全部走声明式 Protobuf 接口、冻结事件契约或同账户 Service Binding，统一由 **Model Router** 收口模型调用、**Storage** 收口 Dropbox 对象存储与恢复演练、**Home** 与 **Fleet** 观测真实运行状态。

```mermaid
flowchart TB
  subgraph Entry["入口层"]
    Web["Web UI / PWA"]
    Mac["Tasks Mac 原生端"]
    Ext["Chrome / Orion 扩展"]
    Agent["个人助理（可换：Claude Duet、ChatGPT Dot 等）"]
    Prog["脚本与编码代理"]
  end

  subgraph Edge["Cloudflare 业务应用层（Workers / DO / D1 / R2）"]
    Tasks["Tasks（任务 · 规划 · Focus · GTD）"]
    Mail["Mail Hero → Todofy / Mailsort"]
    Knowledge["Recall（浏览记录）· Watch（网页监视）"]
    Life["Books（书架）· Piano（练琴）· Money（钱的流向）"]
    Public["Website（静态站）· Links（短链接）· UI 组件站"]
    NewsUI["Newsletter Console（只读控制台）"]
  end

  subgraph Control["平台与控制面（Cloudflare）"]
    MCP["Personal MCP（主工具 + 独立运维连接）"]
    Home["Home（巡检 · 用量 · 金丝雀 · 错误处理）"]
    Fleet["Fleet（只读 VPS / k3s 观测）"]
    Memory["记忆（助理的长期记忆）"]
    API["程序入口（每个程序一把钥匙）"]
    Traces["Traces（请求追踪）"]
    Router["Model Router（模型网关 · 预算上限）"]
    Storage["Storage（Dropbox 隔离存储 · 第二副本 · 演练）"]
  end

  subgraph VPS["VPS k3s 层（无 SSH，Flux 发布）"]
    Platform["Platform Daemon + Observer + Backup"]
    Newsletter["Newsletter 引擎（每日简报）"]
    Codex["Codex Gateway（订阅制结构化推理）"]
    KV["KV Store（共享 KV · Blob · 全文检索）"]
    Convert["Books Convert（PDF 转成可重排的书）"]
  end

  subgraph External["外部依赖"]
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
  Knowledge -->|网页变化由自动化建任务| Tasks
  MCP --> Tasks
  MCP --> Mail
  MCP --> Knowledge
  MCP --> Life
  MCP --> Memory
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

  NewsUI -->|只读隧道| Newsletter
  Convert -->|领取待转换的书| Life
  Platform --> Newsletter
  Platform --> Codex
  Platform --> KV
  Platform --> Convert
  KV -->|只增去重备份| Storage
  Platform -->|HMAC 上报| Fleet
  Fleet --> Home
  Traces --> Home
  Home -->|Ops Service Binding| Edge
```

核心边界与设计原则（完整边界见 [docs/architecture.md](docs/architecture.md)）：

- **严格服务隔离**：应用之间禁止互相导入代码或读写彼此的 D1/R2；共享代码只允许放在 `proto/`、`contracts/`、`packages/`（运行时）与 `tools/`（构建、测试与部署）。
- **单一模型与存储出口**：供应商 API 密钥只保存在 `model-router`（月度预算由 Lean 契约证明不超支）；各应用备份的第二副本与月度恢复演练统一经 `storage` 隔离落地。
- **零信任与无 SSH 发布**：所有 owner 页面由 Cloudflare Access + `@ziyixi/edge-auth` 保护；VPS 上的 Flux 只取本仓库 `main` 签过名、镜像 digest 固定的版本，GitHub Actions 不持有 SSH 密钥或集群管理员静态凭据。
- **机器验证优先**：跨服务不变量用 Lean 4 形式化证明并导出测试用例，仓库规范全部登记在 [tools/rules/rules.toml](tools/rules/rules.toml) 由 CI 自动守卫。

---

## 日常怎么用

按真实使用流而非目录顺序来看，这套个人云主要承接四条主线：

1. **规划与执行（[Tasks](tasks/README.md)）**
   - 在 Web PWA（桌面与手机）与原生 macOS App（SwiftUI + WidgetKit + Sparkle 自动更新）中同步管理 Goals、周计划 Plan、Focus 专注计时与 GTD 回顾；两边功能、设计令牌与 Undo 逻辑保持机器检查对等。
2. **邮件与信息流**
   - **邮件**：[Mail Hero](mail-hero/README.md) 在专用子域收件并归档，经冻结 webhook 投递给 [Todofy](todofy/README.md) 生成摘要与日报；摘要呈现在 Tasks 的 Mail 视图中，由人决定是否收进 Inbox 创建任务。[Mailsort](mailsort/README.md) 独立按阅读时效（P1–P4）分拣 Gmail，不标已读、不删邮件。
   - **每日简报**：[Newsletter](newsletter/README.md) 在 VPS 上每日采编、审校并投递中文简报，[Newsletter Console](newsletter-console/README.md) 只读查看期刊正文、来源漏斗、模型花费与备份状态。
   - **阅读与监视**：[Recall](recall/README.md) 通过 Chrome / Orion 扩展记录浏览时间线、全文搜索与截图，确认归档到 Dropbox 后再释放热存储；[Watch](watch/README.md) 确定性监视网页、订阅与 JSON 变化，保留正文与截图证据，值得看的由自动化在 Tasks 建任务，任务里不带页面文字。
   - **看书、练琴与记账**：[Books](books/README.md) 把 PDF 变成可重排、可批注的书，各设备接着读；[Piano](piano/README.md) 在 iPad 上看谱、翻页、循环难点，断网也能用；[Money](money/README.md) 每天收一次账，对上总数后画成收支流向图。
   - **对外展示与导航**：[Website](website/README.md) 从 Notion 事务式构建纯静态个人站；[Links](links/README.md) 提供零写入、防枚举短链接与 owner 启动器。
3. **AI 代理协作（[Personal MCP](personal-mcp/README.md)）**
   - 通过托管 OAuth MCP 把 Tasks、Mail、Recall、Watch 与工作记忆接入个人助理；助理可随时换（见[换一位助理](personal-mcp/docs/assistant-switch.md)）；另设两条独立 audience 的运维连接：修复轮从一条领 Home 派的工单，主人从另一条查事项、做决定。
   - [记忆](memory/README.md) 存放助理该长期记住的事实、偏好、决定与约定，每条都可查可改，换助理时留在这里。
   - [自动化](flows/README.md) 把几个应用用小步骤连起来，例如论文链接放上书架、写三句话、建一条阅读任务；流程画在页面上、自己跑，每次运行都查得到。
   - [程序入口](api/README.md) 让脚本与编码代理经 HTTPS 或 MCP 调用各应用的同一套接口：每个程序一把钥匙，只能用给过它的方法。
4. **控制面、预算与数据安全**
   - [Home](dashboard/README.md) 每轮巡检所有服务健康、Cloudflare 用量、GitHub Actions 状态与合成金丝雀，按每个错误的卡片处理它们，敏感操作由 WebAuthn Passkey 保护；[Fleet](fleet/README.md) 只读展示 VPS 节点、k3s 工作负载与真实发布状态；[Traces](traces/README.md) 记录每个请求经过哪些服务、每步多久（目前只有 VPS 服务上报）；[Model Router](model-router/README.md) 与 [Storage](storage/README.md) 分别管理模型预算与全云备份/演练。

---

## 全部应用

应用按「替你做什么」分成五组：做事、邮件、信息、钱和平台；组之间怎么依赖见[服务目录](docs/service-catalog.md#domains)。下表由 `tools/service-catalog/catalog.py` 根据各应用的 `app.toml` 自动生成（名称和说明即 Home 上的卡片）：

<!-- BEGIN service-catalog app-table -->
| 组 | 应用 | 名称 | 说明 | 运行在 |
| --- | --- | --- | --- | --- |
| 做事 | [flows](flows/README.md) | 自动化 | 几个应用之间的小流程：一步步画出来、自己跑、每次做了什么都查得到 | Cloudflare |
| 做事 | [tasks](tasks/README.md) | 任务 | 个人任务与规划 | Cloudflare |
| 邮件 | [mail-hero](mail-hero/README.md) | 邮件 › 收件 | 固定地址收件、归档与 webhook 投递 | Cloudflare |
| 邮件 | [mailsort](mailsort/README.md) | 邮件 › 分拣 | Gmail 按阅读时效分级与归档 | Cloudflare |
| 邮件 | [todofy](todofy/README.md) | 邮件 › 摘要 | 邮件摘要与每日报告 | Cloudflare |
| 信息 | [books](books/README.md) | 书架 | 把 PDF 变成好读的书：书架、翻页阅读、批注，各设备接着读 | Cloudflare |
| 信息 | [books-convert](books-convert/README.md) | 书架转换 | 把上传的 PDF 转成可以重新排版的书 | VPS（k3s） |
| 信息 | [newsletter](newsletter/README.md) | Newsletter 引擎 | 每日中文简报引擎：采编与投递；思源笔记里有存档 | VPS（k3s） |
| 信息 | [newsletter-console](newsletter-console/README.md) | 每日简报 | 期刊正文、运行、来源、模型调用与思源存档 | Cloudflare |
| 信息 | [piano](piano/README.md) | 练琴 | 看谱练琴：清晰的五线谱、边弹边翻页、难点循环、铅笔批注，断网也能用 | Cloudflare |
| 信息 | [recall](recall/README.md) | 浏览记录 | 浏览时间线、读过内容的全文搜索与 Dropbox 归档 | Cloudflare |
| 信息 | [watch](watch/README.md) | 网页监视 | 网页、订阅与接口的变化收件箱 | Cloudflare |
| 钱 | [money](money/README.md) | 钱的流向 | 钱从哪来、花到哪去、存进了哪里：每天收一次账，对上总数后画成一张流向图 | Cloudflare |
| 平台 | [api](api/README.md) | 程序入口 | 网页能做的，程序都能做：每个程序一把钥匙，只能用给过它的方法 | Cloudflare |
| 平台 | [codex-gateway](codex-gateway/README.md) | Codex 推理 | VPS Codex 结构化推理服务 | VPS（k3s） |
| 平台 | [dashboard](dashboard/README.md) | 个人控制台 | 本页面：巡检、用量、金丝雀与摘要 | Cloudflare |
| 平台 | [fleet](fleet/README.md) | 服务器 | k3s、系统 daemon 与后台服务状态 | Cloudflare |
| 平台 | [kv-store](kv-store/README.md) | KV 存储 | VPS 共享 KV、Blob 与全文检索存储服务 | VPS（k3s） |
| 平台 | [links](links/README.md) | 短链接 | s.ziyixi.science 短链接与启动器 | Cloudflare |
| 平台 | [memory](memory/README.md) | 记忆 | 个人助理的长期记忆：事实、偏好、决定与约定，可查可改 | Cloudflare |
| 平台 | [model-router](model-router/README.md) | 模型路由 | 模型调用、请求记录与试运行 | Cloudflare |
| 平台 | [personal-mcp](personal-mcp/README.md) | 个人 MCP | 个人助理的工具、记录与事件订阅 | Cloudflare |
| 平台 | [platform](platform/README.md) | 平台运行时 | 运行状态 API；由「服务器」展示状态 | VPS（k3s） |
| 平台 | [storage](storage/README.md) | 存储 | 应用文件与 Dropbox 连接 | Cloudflare |
| 平台 | [traces](traces/README.md) | 请求追踪 | 每个请求经过哪些服务、每步多久、有没有出错；近两周随时可查，更早的按天归档一年 | Cloudflare |
| 平台 | [ui](ui/README.md) | 组件库 | 统一的设计语言：令牌、组件和用法示例 | Cloudflare |
| 平台 | [website](website/README.md) | 个人网站 | ziyixi.science，内容来自 Notion | Cloudflare |
| 平台 | [website-relay](website-relay/README.md) | 网站同步 | 每日检查 Notion 内容并同步静态网站 | Cloudflare |
<!-- END service-catalog app-table -->

---

## 仓库结构

| 目录 | 职责 | 入口文档 |
| --- | --- | --- |
| `<app>/` | 独立应用目录：统一暴露 `//<app>`、`//<app>:check`、`:config`、`:release` 与 `app.toml` | [服务目录](docs/service-catalog.md) |
| `proto/` | 单一 Buf v2 IDL 与自定义 Wire JSON 规范，由 Bazel 生成 TS / Python / Go / Swift / Schema | [proto/README.md](proto/README.md) |
| `contracts/` | 跨服务接口契约、冻结兼容性 fixture 与 Lean 4 形式化证明契约 | [contracts/README.md](contracts/README.md) |
| `packages/` | 共享运行时包（`edge-auth`、`backup-kit`、`ops-kit`、`worker-kit`、`model-router-client`、`ai-kit`、`ui-tokens`、`ui-kit`、`ui-dom`、`ui-charts`、`ui-shell`、`offline-shell` 等） | [组件库](packages/ui-kit/README.md) · [edge-auth](packages/edge-auth/SPEC.md) · [离线可用](packages/offline-shell/README.md) |
| `infra/` | OpenTofu 管理的 Cloudflare Access / D1 / R2 / Tunnel 配置，远端状态强制加密 | [infra/README.md](infra/README.md) |
| `config/` | 公开部署身份（`cloud.toml`）与生成的资源 ID 登记（`resources.toml`），不含秘密 | [config/cloud.toml](config/cloud.toml) |
| `tools/` | Bazel 规则宏、服务目录与配置生成器、新应用脚手架、机器检查规则与恢复演练工具 | [rules.toml](tools/rules/rules.toml) · [Bazel](docs/bazel.md) |
| `skills/` | 可跨项目复用的代理技能（`SKILL.md`、独立脚本与单元测试） | [skills/README.md](skills/README.md) |
| `docs/` | 架构、CI/CD、依赖、文档整理、重建与历史归档文档 | [文档导航](docs/README.md) |
| `handoff/` | 合并后仍开着的事项（`HANDOFF.md` 静态说明流程） | [HANDOFF.md](HANDOFF.md) |
| `private/` | 私有应用子模块（构建时作为 `@private` 挂载，复用父仓工具链与锁文件；公开构建无需初始化） | [private/AGENTS.md](private/AGENTS.md) |

---

## 如何开发

### 1. 环境准备

整个 Monorepo 的外部依赖与工具链版本全部统一锁定在仓库根目录，并由 **Bazel 封闭拉取与执行**（Node、Python、Go、Lean 4、OpenTofu、Prettier、Ruff、Playwright Chromium 等，详见 [docs/dependencies.md](docs/dependencies.md)）。

- **只需安装 Bazelisk**（自动匹配 `.bazelversion`）：所有构建、测试、格式化、代码生成、目录刷新、脚手架与文档检查均通过 `bazel` 运行，不依赖宿主机自行安装的 `node`、`pnpm`、`python3` 或 `ruff`，避免本机版本漂移。
- 如果本地编辑器需要类型补全的 `node_modules` / `.venv` 或物化后的 proto 源码，可运行 `bazel run //proto:materialize`，其余可选本地环境步骤见 [docs/dependencies.md](docs/dependencies.md)。

### 2. 高频开发命令（全部经 Bazel 运行）

```sh
# 构建与检查任意单个应用（所有应用统一入口）
bazel build //tasks
bazel test //tasks:check

# 跑网页无障碍与多视口浏览器检查（1440 / 390）
bazel test //ui/web:ui_check

# 跑 Lean 4 形式化契约证明与导出用例检查
bazel test //contracts/mail-events-v1:check

# 跑文档链接、代码块围栏与 AGENTS/CLAUDE 索引检查（规则 DOCS）
bazel test //.github/scripts:docs_test

# 统一格式化（使用 Bazel 锁定的 Prettier、Ruff 与 Go 格式化工具，不手调排版；支持传入指定路径或 --check）
bazel run //:format
bazel run //:format_ts -- tasks/worker/src/
bazel run //:format_py -- tools/format.py
bazel run //:format_go -- kv-store/go/

# 修改了 <app>/app.toml 或 config/*.toml 后重新生成服务目录、配置与重建顺序
bazel run //tools/cloud-config:generate_cli
bazel run //tools/service-catalog:generate
bazel run //tools/service-catalog:rebuild_order_cli -- --write
bazel test //tools/service-catalog:check

# 修改了 proto/*.proto 后刷新本地生成文件、写回 Schema 并核对兼容性
bazel run //proto:materialize
bazel run //proto:write_schemas
bazel test //proto:check

# 用标准模板新建一个 owner 应用（内部复用 Bazel 锁定的 Python、Prettier 与 pnpm）
bazel run //tools:new_app -- <app-id> --name 应用名称 --description "一句话说明" --domain work|mail|info|money|platform
```

本地启动单个 Worker 调试时，只使用本地绑定、`--local` D1 与应用自己的 `.dev.vars`（不碰 `--remote`），具体命令与 origin 固定要求见各应用 README 或 [todofy/docs/dev-notes.md](todofy/docs/dev-notes.md)。

### 3. 标准开发、规则与发布流程

1. **先读入口**：从 [AGENTS.md](AGENTS.md) 的总索引找到目标应用的 `AGENTS.md` / `README.md`，再看 [HANDOFF.md](HANDOFF.md) 及相关 `handoff/*.md`。
   - 多 Agent 协作约定：Codex 与 Antigravity 读取 `AGENTS.md`，Claude Code 读取同目录只含 `@AGENTS.md` 的 `CLAUDE.md`；规则只写在 `AGENTS.md`。
2. **分支与 PR**：切新分支，首次推送就开 PR（没做完开 draft），说明里写已完成、待完成与验证证据；改代码时同步更新相关文档（每周的 [docs/doc-upkeep.md](docs/doc-upkeep.md) 只负责补漏）。
3. **本地验证与查错**：按影响范围跑对应的 `bazel test`；任何机器规则报错都会给出规则编号（如 `rule SIZE`、`rule DOCS`、`rule UI-KIT`），直接在 [tools/rules/rules.toml](tools/rules/rules.toml) 查对应修法。
4. **合并与自动发布**：尽早推送分支通过 `CI gate`（分支 CI 不部署）；合并后仍开着的事才在 `handoff/` 留一份笔记。合入 `main` 后，CI 按 Bazel 依赖图只构建受影响的 Worker 归档与 VPS 镜像，由 Deploy 工作流按期望状态发布，最终以同 SHA 的 `Personal cloud reconcile` 通过为准（详见 [docs/ci-cd.md](docs/ci-cd.md)）。

---

## 部署与从零重建

日常迭代只需把通过 `CI gate` 的改动合入 `main`。如果是迁移到全新 Cloudflare 账户或全新 VPS，整个云可以按四步从零重建（完整操作与验证边界见 [docs/rebuild.md](docs/rebuild.md) 与 [infra/README.md](infra/README.md)）：

1. 修改 [config/cloud.toml](config/cloud.toml) 与空的 `config/resources.toml`，在仓库外准备私有 bootstrap JSON。
2. 运行 `tools/cloud-bootstrap/bootstrap.py` 初始化加密 OpenTofu 状态、创建 Cloudflare 资源并生成配置与 GitHub secrets。
3. 推送 `main` 运行全量发布，产出各 Worker 与 VPS 镜像及固定安装包（`vps-bootstrap-<SHA>`）。
4. 在 VPS 上执行一次性安装器并完成首次发布激活，随后用 `Personal cloud reconcile` 检查并消除漂移。

# 协作与仓库规则

## 索引

本文件是所有 agent（Codex、Claude、Antigravity 等）的总入口：先查本节入口，再读下文的共同规则。根文件限制为 24,000 UTF-8 字节，展开说明写入对应手册。
Codex 与 Antigravity 直接读 `AGENTS.md`；Claude Code 读同目录的 `CLAUDE.md`，它只导入旁边的 `AGENTS.md`。规则只写在
`AGENTS.md`：给目录新加 AGENTS.md 时，在旁边放一份同样的 CLAUDE.md，并登记进下面的表 [规则 DOCS]。

| 要做什么 | 先读 |
| --- | --- |
| 接手进行中的工作 | [进度文档](HANDOFF.md#the-progress-document)、开着的 PR，再读 [handoff/](handoff/) 里相关的笔记 |
| 找文档、判断事实该写在哪里 | [文档导航](docs/README.md) |
| 理解服务边界与数据流 | [架构](docs/architecture.md)、[服务目录](docs/service-catalog.md) |
| 新建或改造服务、写故障测试 | [服务框架](docs/service-kit.md)；几个服务共用的功能是[插件](docs/service-plugins.md)，定时与长任务见 [Jobs](docs/jobs.md) |
| 构建、检查与发布 | [Bazel](docs/bazel.md)、[CI/CD](docs/ci-cd.md) |
| 查机器检查的规则与修法 | [tools/rules/rules.toml](tools/rules/rules.toml) |
| 换模型或改提示词，先考一遍 | [考卷](tools/evals/README.md)（题目在私有仓库） |
| 依赖与升级 | [依赖管理](docs/dependencies.md)、[依赖升级](docs/dependency-upgrades.md) |
| 让文档跟上代码 | [文档整理](docs/doc-upkeep.md) |
| 本项目的定时运行：有哪些、漏跑怎么补、每周整理 | [定时运行](docs/scheduled-runs.md)；各部分的手册是[规则巡检](docs/rules-audit.md)、[CI 健康](docs/ci-health.md)、[分支与 PR 清理](docs/branch-hygiene.md) |
| 改接口、合同或鉴权 | [proto](proto/README.md)、[contracts](contracts/README.md)、[edge-auth SPEC](packages/edge-auth/SPEC.md) |
| 在云端打开自己的网页，不用登录 | [云端浏览器](tools/cloud-browser/README.md) |
| 改网页界面 | [组件库](packages/ui-kit/README.md)、[图表](packages/ui-charts/README.md)（展示站 [ui](ui/README.md)） |
| 云资源、重建与恢复 | [infra](infra/README.md)、[重建](docs/rebuild.md) |
| 私有子模块 `private/` | [private/AGENTS.md](private/AGENTS.md)、[private/HANDOFF.md](private/HANDOFF.md)：私有应用的规则与交接只在那里 |

各应用目录有 AGENTS.md 就读它，没有就读它的 README；下文“应用入口与补充约束”另列各应用的设计与运行文档。

<!-- BEGIN service-catalog agent-index -->
| 应用 | 先读 | 是什么 |
| --- | --- | --- |
| api | [AGENTS](api/AGENTS.md) | 网页能做的，程序都能做：每个程序一把钥匙，只能用给过它的方法 |
| books | [AGENTS](books/AGENTS.md) | 书架：把 PDF 变成好读的书，翻页阅读与批注 |
| books-convert | [README](books-convert/README.md) | 把上传的 PDF 转成可以重新排版的书 |
| codex-gateway | [README](codex-gateway/README.md) | VPS 上的 Codex 结构化推理服务 |
| dashboard（Home） | [README](dashboard/README.md) | 个人控制台：巡检、用量、运维事项 |
| fleet | [AGENTS](fleet/AGENTS.md) | VPS、k3s 与后台服务状态，只读 |
| flows | [AGENTS](flows/AGENTS.md) | 几个应用之间的小流程：一步步画出来、自己跑、每次做了什么都查得到 |
| links | [AGENTS](links/AGENTS.md) | 短链接与启动器 |
| mail-hero | [AGENTS](mail-hero/AGENTS.md) | 固定地址收件、归档与 webhook 投递 |
| mailsort | [AGENTS](mailsort/AGENTS.md) | Gmail 按阅读时效分级与归档 |
| memory | [AGENTS](memory/AGENTS.md) | 个人助理的长期记忆：事实、偏好、决定与约定，可查可改 |
| model-router | [AGENTS](model-router/AGENTS.md) | 模型调用、请求记录与月度预算 |
| money | [AGENTS](money/AGENTS.md) | 钱的流向：收账、对账与流向图 |
| newsletter | [AGENTS](newsletter/AGENTS.md) | 每日简报引擎，VPS 容器 |
| newsletter-console | [AGENTS](newsletter-console/AGENTS.md) | 每日简报的只读控制台 |
| personal-mcp | [AGENTS](personal-mcp/AGENTS.md) | 个人助理（任何一家，可随时换）的私人工具、工作记录和运维连接 |
| piano | [AGENTS](piano/AGENTS.md) | 看谱练琴：清晰的五线谱、边弹边翻页、难点循环、铅笔批注，断网也能用 |
| platform | [README](platform/README.md)、[Flux](platform/flux/README.md) | VPS 服务的 Flux 清单与运行状态 API |
| recall | [AGENTS](recall/AGENTS.md) | 浏览时间线、全文搜索与 Dropbox 归档 |
| storage | [AGENTS](storage/AGENTS.md) | 应用文件与 Dropbox 连接 |
| tasks | [AGENTS](tasks/AGENTS.md) | 任务与规划，网页端与 Mac 端 |
| todofy | [README](todofy/README.md)、[开发约束](todofy/docs/dev-notes.md) | 邮件摘要与每日报告 |
| traces | [AGENTS](traces/AGENTS.md) | 请求追踪：一个请求经过哪些服务、每步多久、有没有出错 |
| ui | [README](ui/README.md) | 组件库展示站 |
| watch | [AGENTS](watch/AGENTS.md) | 网页、订阅与接口的变化收件箱 |
| website | [README](website/README.md) | 个人网站，内容来自 Notion |
| website-relay | [README](website-relay/README.md) | 每天和按需请求网站检查内容并发布 |
<!-- END service-catalog agent-index -->

## 接手与授权

- 先读 [HANDOFF.md](HANDOFF.md)（静态说明），并按目标 `Area:` 过滤阅读相关的 `handoff/*.md`（`python3 tools/handoff/handoff_reap.py --list --area <slug>`），再读目标应用的 README 和 AGENTS。目录入口见 [README](README.md)。
- 谁在做什么、做到哪、下一步和卡在哪，记在私有仓库 `tracking` 分支的[进度文档](HANDOFF.md#the-progress-document)里：开工、开 PR、合并、
  卡住、停下时改自己那一节，做完拿掉。定时运行和一个小 PR 就做完的事不用记。
- 进行中的工作就是开着的 PR：尽早推送并开 PR（没做完就开 draft，分支 CI 不部署），说明里写已完成、待完成、合并顺序、
  实测证据与上线后检查，写到没有聊天记录的人也能接手；合并后它就是记录，不再另写交接文件。
- PR 只用 `python3 tools/pull-request/open_pr.py --title <标题> --body-file <文件>` 开，不用自己的登录开：主线提交的作者是开 PR 的账号，
  要显示为 `ziyixi-robot` 而不是 owner。用自己的登录开了也会被自动关掉，由它换一个新编号重开，接着用新的那个。
  两个仓库里分支提交的作者也是它，[写法](docs/ci-cd.md#opening-a-pull-request)。
- 合并后仍开着的事（等 owner、等自然运行验收、有意留下的）才在 `handoff/<slug>.md` 写一份笔记：slug 用泛称，开头写
  `Updated:`、`Area:` 与 `Check:`（机器探针、`agent: <看什么>`，或只有 owner 能做的 `owner: <最小动作>`）。谁看到它做完就删掉，
  在那个 PR 里写看到了什么；每周文档整理运行 `tools/handoff/handoff_reap.py --apply` 删掉探针已通过的 [规则 HANDOFF]。
  最新已验证发布以 main 的 `CI gate` 和同 SHA reconcile 为准，不写进 HANDOFF；不写 run ID 或 Worker version 账本。
- 改代码的 PR 同时更新它说到的 README、docs 与 AGENTS；每周的[文档整理](docs/doc-upkeep.md)只补漏，不代替这一步。
  文档整理在同一次运行里开 PR、`CI gate` 通过后自己合并，记录写在 PR 说明与提交 trailer `Doc-Upkeep:`。
- 设计请求只授权设计。读取个人内容、访问私有生产数据、写 VPS、部署、提交和推送须有当前任务的授权；不要扩大范围。
  可恢复的已授权工作自主完成，不重复索取已有授权。
- 范围只限制改什么，不限制说什么。看到值得改、但本次任务、授权或 runbook 不许你改的地方（代码、规则、检查、提示词、
  预算、流程或别的应用），既不静默也不顺手改：最终汇报末尾写「超出范围的建议」一节，每条一句建议，附依据和本次没做的原因，
  没有就写「无」。无人值守的定时运行把不是「无」的条目交出去：Claude 项目的定时运行
  （[清单与做法](docs/scheduled-runs.md)）用 `message_coordinator` 发给项目协调者；Codex 的运行经 Personal MCP
  `inbox_add`（`kind: "suggestion"`）记入 `agent_inbox`，由助理晨报转告或后续线程跟进。这不算问 owner，也不放宽任何
  写入范围。建议落进公开仓库或
  日志时同样只用泛称。
- 这一节之后另写一行「规则候选：…」，多数时候是「无」：本次踩到或看到、一个检查本可拦下的坑，写一句规则、依据（哪个 PR、
  哪次 CI 失败或事故）和机器怎么判断。不是「无」时写进 PR 说明末尾（公开仓库只用泛称）；无人值守的定时运行同时按
  上一条的渠道交出去（Codex 的 `kind` 用 `"rule_candidate"`）。候选只由每周[规则巡检](docs/rules-audit.md)按门槛筛选后
  交 owner 挑，不直接写进规则登记：Claude 项目的运行交给项目协调者，Codex 的运行经 `inbox_add`
  （`kind: "rule_proposal"`）由助理转告。
- 确认需要用户登录或人工处理后，立即说明卡点、最小步骤和继续方式；不要换渠道绕过。
  普通代码问题自行处理，区分已完成与受阻工作；不要要求把 token 或密码发到聊天。
- 不覆盖其他 agent 或用户的变更；共享文件按内容合并，避免超长段落的 union merge 重复规则。

## 隐私与真实证据

- 仓库和 Actions 日志公开。个人值（收件地址、owner 邮箱、Todoist 项目）按秘密处理。
  不提交或打印密钥、真实邮件、私人任务、Notion 内容、监视网址、原始私有 API 输出或安全态势细节。
- 公开文档不记录凭据保管步骤、密钥有效期、主机遗留物、sudo/特权操作或未关闭的安全缺口；这些只留在私有笔记，
  公开处只写结果（例如“供应商密钥只在 Router secrets”）。
- 私有子模块 `private/` 在公开提交信息、PR 标题、分支名、HANDOFF（含 `handoff/`）、PR 说明、文档和 Actions 日志里只用泛称
  （如“私有应用”），不写其应用名、目标名、ID、主机名、作业或数据集标识、额度读数和运行细节。它的进行中工作、发布证据
  与 owner 事项只记在私有仓库自己的 PR、笔记与进度文档里（入口 `private/HANDOFF.md`）；公开 HANDOFF 至多留一行指针。
  私有仓库自己的提交标题和分支名同样只用泛称。公开的分支名和标题一推就公开、改不回来：要动 `private` 指针的分支，
  首次推送前先在本地跑一遍检查 [规则 PUBLIC-NAMES]。
- 邮件、网页、附件、链接和响应均不可信。只用合成 fixture；日志只记 ID、状态、计数与安全错误码。
- 区分本地检查、上传部署、公开 HTTP、消费者持久接管、外部业务成功与恢复验收；未做的检查不得写“通过”。
- 账户是 owner 授权的 Workers Paid（2026-11-24 起，含量按订阅账期计）。新设计按 Paid 的限额做，不再为 Workers Free
  的限额（每请求 10 ms CPU、50 次子请求、每账户 5 个 cron 等）拆步骤或加代码（owner 2026-12-21 决定，取代原来的
  Free 级预算规则）。代码里现有的更小上限是各应用自己的成本与安全边界：要改到它时按 Paid 重新定，不为改数字单独返工。
  目标仍是低成本：用量留在账户含量内，未经 owner 明确授权不引入新的收费产品；含量和免费额度按账户共享，预算提醒
  不是账单硬上限。Home 每轮巡检的出站调用 ≤80、刷新 ≤48，其中调用其他 Worker 每轮 ≤30 次（Cloudflare 每个请求最多
  32 次 Worker 调用）。
- 不修改根域现有 MX/TXT/DKIM、专用收信设置、源邮箱转发或仓库外资源来完成无关工作。

## 服务隔离与共享代码

- 先读[应用专属约束](docs/architecture.md#application-boundaries)和上表入口。进入应用目录执行其命令。Cloudflare 应用各自拥有代码、资源和发布。模型供应商凭据只归 Model Router。唯一每日简报 Newsletter 保持独立 VPS 容器。
- `app.toml` 必填 [domain](docs/service-catalog.md#domains)。应用间只走 proto，不读对方的库、桶、队列或卷，不互相导入代码、配置或测试工具。平台只用自身或共用合同读取业务应用，代表 owner 办事的两个入口（个人 MCP、程序入口）除外。`tools/service-catalog/domain_baseline.json` 只减不增 [规则 ISOLATION]。
- 只共享 `contracts/`、`proto/`、`packages/`。同语言第二处使用即抽到共享包，测试、构建和部署则进 `tools/`，评审拒绝第三份副本。应用自己的 `tools/` 下的 owner 本机工具也可用根工具。生产源码和共享包不得导入工具或应用。跨语言 wire-profile、access、jobkit 共用 JSON 合同向量 [规则 SHARED-CODE]。
- 实现 target 放所属子目录 BUILD，各层保留入口，父层以显式依赖聚合。包、生成代码和使用者都声明真实依赖，CI 按 Bazel 图选择检查和发布，不另维护路径表。文档只进实际读取它的闭包。应用根提供同名产物、`:check`、`:config`、`:release`。最小可见性，`//visibility:public` 仅给私仓引用或全体共用目标，新增说明理由 [规则 VISIBILITY]。
- `packages/` 通过 `workspace:*` 编入使用者。`edge-auth` 零运行时依赖，独占 owner 邮箱匹配，不复制 JWT、CSRF、私有响应头。VPS 两个 Python 验证方共用 `packages/py-access` 和 PyJWT，分别核对机器与 owner 断言，不比邮箱。改 Cookie、token 来源、邮箱、nbf、开发绕过、派生或报错前看 [SPEC 第 4、5.4 节](packages/edge-auth/SPEC.md)。

## 机器检查的规则

- [登记表](tools/rules/rules.toml)列检查、台账和修法。能自动判的先做检查，再登记并在这里引用 [规则 RULES]。仅按 owner 任务需要或 owner 从[巡检](docs/rules-audit.md)选定的长期规则新增。超 `max_rules` 就同批删并旧规则，上限只由 owner 改。每周从候选、已合 PR、CI 失败里筛反复两次或一次事故、长期稳定且可检查的规则，最多提两条并给出可删项，不自行增删。
- 旧问题台账是上限，修完按登记命令调低。禁加问题或放宽检查。仅规则允许的私仓 public 引用可手改台账并在 PR 说明。`--write-baseline`、`ESLINT_SUPPRESSIONS=prune` 只减，冻结全部只限新规则或新接入，CSS 全量重写前确认无新增。详见 [Bazel](docs/bazel.md#package-ownership)。
- 共享配置只在 `tools/config/`。TS 继承基础配置，只写 include/exclude，新项目用严格底线 [规则 TS-FLOOR]。ESLint 使用共享预设，共用规则进预设，依赖只装根（网站除外）。包用 `package_lint`，脚本用 `scripts_lint` [规则 LINT-COVERAGE]。Worker 不跨请求共享未完成的 Promise，只缓存结果，无请求 I/O 的例外说明原因 [规则 LINT-TS]。
- TS/JS、Python、Go 超体量或复杂度就拆，禁用注释不能绕过 [规则 SIZE]。排版由工具决定。TS/JS、CSS 用 Prettier，整份生成物登记忽略，生成区段按目录生成器用 prettier-ignore [规则 LINT-TS]。Go 用锁定 gofmt 和两仓 nogo [规则 GO-STYLE]。
- 测试在一天里任何时刻、往后几周里结果都一样：日期自己给定或从现在推，不写会过期的日期 [规则 TEST-CLOCK]。
- Python 用 Ruff format，继承共享配置，私仓按测试同步副本，Newsletter 保留更严标准。禁用 select/ignore 减规则，有意的单条 noqa 注明原因。有 requires-python 同时设 target-version [规则 PY-STYLE]。非测试函数写类型，保留 Newsletter mypy [规则 PY-TYPES]。
- 两仓工作流在 `config/github-workflows.toml` 同步登记用途、定时与责任，新增、删除、改定时同时跑 `.github/scripts/github_workflows.py`。权限逐项注释，复合 action 与脚本同审。ShellCheck 例外在上一行写编号和原因，公开工作流里联网的 git 命令经 `git_remote.py`（有时限，会重试），私仓检查用 Mac/Linux 均支持的工具语法 [规则 WORKFLOW]。
- 界面只做浅色。CSS 用 `@ziyixi/ui-tokens`，颜色值与颜色函数只在令牌文件，不用 `!important` [规则 CSS]。网页用 `packages/ui-kit`，缺控件先补库，不复制控件或新增原生下拉、日期、勾选、确认框 [规则 UI-KIT]。每个页面进入 `ui_check()`，合成 `ui_check.json`，Chromium 1440/390 验无障碍、横滚和错误 [规则 UI]。
- Tasks 功能两端都有 [规则 TASKS-PARITY]，同屏一起改 [规则 TASKS-UI-PARITY]。Mac 只用自绘控件 [规则 MAC-CONTROLS]，悬停区整块可点 [规则 MAC-HIT-AREA]，初始状态不放 onAppear [规则 MAC-APPEAR-STATE]。
- 用 `tools/new_app.py` 建应用。在 `app.toml` 的 `[platform]` 声明备份、第二副本、恢复演练、监控或明确豁免。每个 D1、R2、Durable Object 类和 VPS 卷在 `[[platform.data]]` 记内容、丢失影响与上限。应用能报的每个错误在 [`[[signals]]`](docs/service-catalog.md#signals) 写一张卡，几个应用共有的写在插件的 `plugin.toml`；新卡必须写能触发它的故障测试 [规则 PLATFORM]。

## IDL 与合同

- 版本统一由根 pnpm catalog 与锁、pyproject/uv.lock、go.mod/go.sum 管理，禁成员锁。Node 26 和 Python 3.14 见[依赖](docs/dependencies.md) [规则 DEPENDENCIES]。
- Cloudflare owner API 的 IDL、工具链、手写运行时归 [proto](proto/README.md#http-apis)，用共享转码器、类型客户端、wire JSON 及唯一 `@ziyixi/proto/protobuf`，不重复定义或默认 ProtoJSON。生成物不提交，安装与检查前跑 `ensure.mjs`，Python 由构建后端生成，使用者更新包级 Bazel 依赖。
- 读正文前验证 Access JWT、Origin 与写入 CSRF。机器独立鉴权。更新用 update_mask、竞争用 etag，列表分页和有界索引。按 Google RPC Status 返回原因，仅依赖失败可重试 UNAVAILABLE，意外错误 INTERNAL。兼容回复提示刷新，不提前删兼容窗口。
- [合同](contracts/README.md)不放应用实现。生成 Schema 不手改，legacy、冻结字节与历史证据保留。`tools/bazel/lean/defs.bzl` 的 `lean_contract` 只证规则并导出用例，实现手写并消费用例，改规则开新版 [规则 LEAN-CONTRACT]。删除备份先登记 [实现](contracts/backup-retention-v1/README.md)并通过 gate，`exceptions.toml` 只减，修复时同提交删例外。模型预算只在 Router 的 `settings/budget.json`，由[预算合同](contracts/model-budget-v1/README.md)证明上限。
- Mail Hero 拥有 `mail.received.v1`。改 IDL 后在 `proto` 重新生成 Schema，改 payload 构建器后在 `mail-hero/worker` 更新合同，随同一提交验证消费者。所有 fixture 的 event_id 和 message.id 各自唯一，重试复用冻结的身份、目标与字节。
- [运维与接口边界](docs/architecture.md#operations-and-api-boundaries)适用于每个入口。应用 Ops 仅同账户绑定。两条运维连接令牌不通用。Home 按每个错误的卡片处理，修复轮只领它派的工单 [做法](docs/ci-cd.md#repairs-without-the-owner)。检查全绿即合，不跨 agent 复查 PR；Claude 自己的 PR 可让另一 Claude 看；方案与文档动手前互看。谁能登录、钥匙能做什么、修复系统自己的刹车、预算和删除数据，仍要 owner 点头。禁止扩大权限。

## 生产配置与发布

- Worker 的 `wrangler.toml` 顶层是唯一生产来源，不加 env 分段、keep_vars 或抢先匹配的配置，测试配置在测试旁 [规则 WRANGLER]。只用本地绑定、各应用 `.dev.vars` 与 D1 `--local`，开发禁用 `--remote`。静态非个人非秘密设置才提交，个人值用 `--secrets-file`。只在 1Password 改密钥，登记 `config/github-secrets.toml`，只由 Secrets sync 同步，GitHub 副本不手改 [规则 SECRETS]。
- [设置快速通道](docs/ci-cd.md#settings)只限单独变更的独立设置值，运行上限写在代码里，组内 `:settings_check` 与 Lean 证明，记录在 PR。访问、权限、安全仍走完整流程。运维开关同步 `config/github-variables.toml`，连 BUILD_SHA 由包装器校验注入，运行时仅能收紧。禁绕过包装器。
- 私仓的改动：推私仓分支，在父 PR 里钉它的最后一个提交，一次 `CI gate` 全绿后只合父 PR，Settings 会把私仓 main 移到所钉提交（[做法](docs/ci-cd.md#a-private-change)）。不手工合进私仓 main。gitlink 只前进。并入私仓 main 时同时并入父仓 main。
- 禁代理代批 PR、部署审核、保护规则或修改仓库、分支、环境保护。完整 CI gate 绿才 squash 精确 head。main 前进时按[合并规则](docs/ci-cd.md#merging-a-green-branch)运行 `tools/bazel/ci/merge_ready.py <head>`，MERGE_READY 直接合，冲突或同文件才合 main 后等绿重判。追踪含本次提交的最新主线，红即修，pending、cancelled 不算绿。
- 生产只经授权 main Actions，PR 不取生产凭据。CI 构建，Deploy 按 [deploy-state](docs/ci-cd.md#desired-and-observed-state) 发布，VPS 由 Flux 核签拉取，无自动回退。保留各应用并发组与发布顺序，Tasks 等 Todofy，Home 等 Tasks，Home 也等所绑 Ops。改共享配方必须审[金丝雀覆盖](docs/ci-cd.md#what-runs)，默认只发 Newsletter console，其余使用者预检。若影响其他 Worker 发布内容或触及未覆盖路径，落地提交 trailer 必带 `Release-All: true`。更新可达性同步守卫。改配置先做 hostname guard，逐项审核主机移除和接管，不覆盖其他 Worker 或 DNS。
- 按[发布与恢复](docs/ci-cd.md#production-ordering-and-recovery)核实际发布与同 SHA 对账，含 VPS、私有通道、资源和漂移。跳过、过期、等锁后未比对均不算成功。Worker 看发布时核验，全部比对在每日和手动 check/repair。Home 变更等下次巡检核差异，禁靠关闭提醒验收。
- Access 与 D1/R2 存在性由 `infra/` 管理，禁手改。删除、替换、移除和重建已消失资源走带 expect 的 gated Infra apply。新密钥或变量同步接入 `tools/cloud-bootstrap --mode fresh`，shell 禁硬编码个人证书指纹 [规则 REBUILD-PARITY]。

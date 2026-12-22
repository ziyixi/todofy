# 协作与仓库规则

## 索引

本文件是所有 agent（Codex、Claude、Antigravity 等）的总入口：先从本节找到要读的文件，再读下文的共同规则。
Codex 与 Antigravity 直接读 `AGENTS.md`；Claude Code 读同目录的 `CLAUDE.md`，它只导入旁边的 `AGENTS.md`。规则只写在
`AGENTS.md`：给目录新加 AGENTS.md 时，在旁边放一份同样的 CLAUDE.md，并登记进下面的表 [规则 DOCS]。

| 要做什么 | 先读 |
| --- | --- |
| 接手进行中的工作 | [HANDOFF](HANDOFF.md)，再读 [handoff/](handoff/) 里相关的文件 |
| 找文档、判断事实该写在哪里 | [文档导航](docs/README.md) |
| 理解服务边界与数据流 | [架构](docs/architecture.md)、[服务目录](docs/service-catalog.md) |
| 新建或改造服务、写故障测试 | [服务框架](docs/service-kit.md)；几个服务共用的功能是[插件](docs/service-plugins.md) |
| 构建、检查与发布 | [Bazel](docs/bazel.md)、[CI/CD](docs/ci-cd.md) |
| 查机器检查的规则与修法 | [tools/rules/rules.toml](tools/rules/rules.toml) |
| 换模型或改提示词，先考一遍 | [考卷](tools/evals/README.md)（题目在私有仓库） |
| 依赖与升级 | [依赖管理](docs/dependencies.md)、[依赖升级](docs/dependency-upgrades.md) |
| 让文档跟上代码 | [文档整理](docs/doc-upkeep.md) |
| 本项目的定时运行：有哪些、漏跑怎么补、每周整理 | [定时运行](docs/scheduled-runs.md)；各部分的手册是[规则巡检](docs/rules-audit.md)、[CI 健康](docs/ci-health.md)、[分支与 PR 清理](docs/branch-hygiene.md) |
| 改接口、合同或鉴权 | [proto](proto/README.md)、[contracts](contracts/README.md)、[edge-auth SPEC](packages/edge-auth/SPEC.md) |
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
| flows | [README](flows/README.md) | 几个应用之间的小流程：一步步画出来、自己跑、每次做了什么都查得到 |
| kv-store | [README](kv-store/README.md) | VPS 共享 KV、内容寻址 Blob 与 FTS5 存储服务 |
| links | [AGENTS](links/AGENTS.md) | 短链接与启动器 |
| mail-hero | [AGENTS](mail-hero/AGENTS.md) | 固定地址收件、归档与 webhook 投递 |
| mailsort | [AGENTS](mailsort/AGENTS.md) | Gmail 按阅读时效分级与归档 |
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
- 每个分支在自己的提交里维护一个 `handoff/<slug>.md`（slug 用泛称，开头写 `Branch:`、`Status:`、`Updated:`）：已完成、
  待完成、合并顺序、实测证据与上线后检查，写到没有聊天记录的人也能接手。只改本分支的文件，根 HANDOFF.md 只随流程或
  边界变化。进行中的分支尽早推送，分支 CI 不部署。
- 合并前最后一个提交把它移到 `docs/history/handoff/<日期>-<slug>.md`（`Status: merged`，放弃为 `abandoned`）；工作做完时
  归档随最后一次推送一起提交，不为归档单独再推一次、多等一轮 CI（CI 红了修完再推，归档留着）。仍待 owner
  或自然运行验收的事项写成 `Branch: none`、`Status: follow-up` 的文件并附 `Area:` 与 `Check:`（机器探针或 `owner: <最小动作>`），
  做完或由每周文档整理运行 `tools/handoff/handoff_reap.py --apply` 自动核销归档。CI 拒绝描述已合并或已删除分支的文件
  [规则 HANDOFF]。
  最新已验证发布以 main 的 `CI gate` 和同 SHA reconcile 为准，不写进 HANDOFF；不写 run ID 或 Worker version 账本。
- 改代码的 PR 同时更新它说到的 README、docs 与 AGENTS；每周的[文档整理](docs/doc-upkeep.md)只补漏，不代替这一步。
  文档整理在同一次运行里开 PR、`CI gate` 通过后自己合并，记录写在 PR 说明与提交 trailer `Doc-Upkeep:`，不建 handoff 文件。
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
- 私有子模块 `private/` 在公开提交信息、PR 标题、分支名、HANDOFF（含 `handoff/` 与存档）、文档和 Actions 日志里只用泛称
  （如“私有应用”），不写其应用名、目标名、ID、主机名、作业或数据集标识、额度读数和运行细节。它的进行中工作、发布证据
  与 owner 事项只记在私有仓库自己的 handoff 文件里（入口 `private/HANDOFF.md`，同样按分支拆分）；公开 HANDOFF 至多留一行指针。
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

- Cloudflare 应用各自拥有代码、资源和发布；模型供应商凭据统一由 Model Router 持有。Newsletter 仍是独立 VPS 容器服务，不改成 Worker。
  Brief 已于 2026-10-28 按 owner 决定退役（代码已删除，Cloudflare 资源按 HANDOFF 步骤下线）；它的来源采集并入 Newsletter 的研究员，
  Newsletter 是唯一的每日简报。
- 应用从不互相导入代码、配置或测试工具。允许共享的只有 `contracts/`、`proto/`、`packages/`；
  `tools/` 只供测试、构建、部署脚本和应用自己 `tools/` 下的 owner 本机工具使用，生产源码与包不得导入应用或这些工具
  [规则 ISOLATION]。
- 每个应用在 `app.toml` 用 `domain` 写明属于哪一组：做事、邮件、信息、钱、平台（[服务目录](docs/service-catalog.md#domains)）。
  平台组不依赖业务组，只经平台自己的或共用的合同（如 `ops.v1`）读业务应用；只有两个入口例外，个人 MCP（给助理）
  和程序入口（给程序），它们的工作就是经各应用的 proto 接口替 owner 办事。两组之间只走 proto 接口，不读彼此的
  D1、R2、KV、队列、Durable Object 或 VPS 卷。以前的例外记在
  `tools/service-catalog/domain_baseline.json`，只减不增；新应用和新绑定不往里加 [规则 ISOLATION]。
- 同一语言内第二个应用需要同一段代码时，把它移进 `packages/`（运行时）或 `tools/`（测试、构建、部署），不再复制；评审拒绝第三份副本，
  BUILD 标签不指向其他应用、共享代码不指向应用；跨语言实现（`wire-profile`、`access`、`jobkit`）由同一份共享 JSON 合同测试向量约束 [规则 SHARED-CODE]。
- target 只对需要它的包可见（`//<app>:__subpackages__`、`//packages:__subpackages__`、`:__pkg__`）；`//visibility:public`
  只留给私有仓库引用的标签（package_group 不能指向另一个仓库）和确实人人都用的目标，增加要说明理由 [规则 VISIBILITY]。
- `packages/<name>` 以 `workspace:*` 写进使用者的 package.json，依赖由根 `pnpm-lock.yaml` 锁定，编译进各应用；不是独立服务。
  `edge-auth` 保持零运行时依赖，不在应用里复制 JWT、CSRF 或私有响应头实现。VPS 上的 Python 服务核对 Access 断言只是配置
  维护中的 PyJWT，两者共用 `packages/py-access`（Codex 网关核对机器断言，Newsletter 控制台监听核对 owner 身份断言，都不比对邮箱）；owner 邮箱匹配只在 edge-auth。
- Cookie、token 来源、邮箱匹配、nbf、开发绕过、密钥派生和错误映射属于应用行为；改前核对
  [edge-auth SPEC §4、§5.4](packages/edge-auth/SPEC.md)。
- 包、生成代码和使用者在 `BUILD.bazel` 声明实际依赖；CI 通过 Bazel 图选择受影响检查和发布，不维护另一份路径映射。
  应用根提供同名发布产物、公开 `:check`、`:config` 和 `:release`；子目录实现目标保持应用内可见。
  各层保留本目录的主要入口；更深层源码、测试和脚本的实现 target 放在所属子目录的 BUILD，父层通过明确依赖聚合。
  文档只有被构建或检查实际读取时才进入相应闭包。说明见 [Bazel](docs/bazel.md) 和 [CI/CD](docs/ci-cd.md)。

## 机器检查的规则

- 机器能判断的规则都写成检查，登记在 [tools/rules/rules.toml](tools/rules/rules.toml)：每条一个编号，写明执行它的检查、
  冻结旧问题的台账和修复命令，检查失败时按编号查修法 [规则 RULES]。这里只写为什么和机器判断不了的部分；新规则先有检查，
  再登记，再在这里引用编号。登记只收最重要、几个月不变的规则，条目不超过 `max_rules`：新规则只在 owner 交代的任务本身
  需要它、或 owner 从规则巡检的候选里挑中时才加，超上限就在同一改动里删掉或并掉一条，上限只由 owner 改。
  每周的[规则巡检](docs/rules-audit.md)补检查还抓不到的漏，不代替检查；它也从「规则候选」、本周合并的 PR 与 CI 失败里
  筛候选（踩过两次或出过一次事故、几个月不变、机器能判断），每周至多两条，连同该删的旧规则交 owner 挑，自己不增删规则。
- 台账只冻结规则出现前的旧问题：计数只许下降，下降照常通过，修完用登记的命令记下更低的计数。台账是上限而不是精确相等，
  两个各自改进的分支合并后 main 仍是绿的。登记的台账写入命令（`--write-baseline`、`ESLINT_SUPPRESSIONS=prune`）只降低
  计数、删去条目，从不升高或新增；`ESLINT_SUPPRESSIONS=all` 与 Ruff 的 `--write-baseline --all` 冻结全部现有问题，只在新开
  规则或新接入包时用；`CSS_CHECK=baseline` 仍整份重写，只在修完、没有新问题时用。这些命令都不用来放过新问题；规则允许的
  升高（私有仓库引用的 public 标签，[规则 VISIBILITY]）手改台账并在 PR 里写原因。
- 各工具的共享配置只在 `tools/config/`。应用的 tsconfig 用 `extends` 继承基础配置、只写自己的 include/exclude，
  新项目从严格底线起步 [规则 TS-FLOOR]。应用的 `eslint.config.js` 只导入 `tools/config/eslint.mjs` 的预设（`worker`、
  `web`、`scripts`），两个应用都要的规则加进预设，不在应用里各写一份；ESLint 及其插件只装在根 `package.json`
  （网站除外）；共享包用 `package_lint`，部署脚本与工具目录用 `scripts_lint` [规则 LINT-COVERAGE] [规则 LINT-TS]。
  Worker 代码不把一个请求的 Promise 存在模块或工厂作用域给别的请求等：发起它的请求一断开，它就永远不会完成，
  只缓存已经得到的值；确无请求 I/O 的写原因豁免 [规则 LINT-TS]。
- 体量与复杂度有上限，TS/JS、Python 与 Go 同一把尺 [规则 SIZE]：超了就拆，不加禁用注释绕过。
- 排版只由格式化工具决定，不手调：TS/JS 与 CSS 用 Prettier（根 `.prettierrc.yaml`，网站用自己的）[规则 FORMAT-TS]，
  Python 用 `ruff format` [规则 PY-STYLE]，Go 用锁定 SDK 的 `gofmt` 并由 `go_sdk.nogo` 覆盖公开与私有 Go 目标做编译期静态分析 [规则 GO-STYLE]。生成器逐字节核对的整份文件列进 `.prettierignore`，生成在字面量或顶层语句里的
  区段带 `// prettier-ignore`（`tools/service-catalog/catalog.py` 的做法）。
- 颜色是设计令牌：CSS 只用 `@ziyixi/ui-tokens` 的令牌，十六进制、颜色名和颜色函数只在 `packages/ui-tokens/src/tokens.css`；
  不用 `!important` 抢优先级；页面只有浅色，不跟随系统的深色设置（owner 2026-12-22 决定）[规则 CSS]。
- Python 的 ruff 配置都 `extend` `tools/config/ruff.toml`（Newsletter 保留自己更严的一份；私有仓库 extend 它根目录下
  与之逐字节相同、由测试核对的副本，旧问题记在它自己的台账），不用 `select`/`ignore`
  去掉规则（单条确属有意的写 `# noqa: <code>` 加原因）；带 `requires-python` 的 pyproject 自己写 `target-version`
  （否则 Ruff 按 3.14 排版，旧解释器读不了）[规则 PY-STYLE]。每个函数都写类型标注
  （测试函数除外；Newsletter 保留自己的 mypy_test）[规则 PY-TYPES]。
- 工作流、复合 action 与 shell 脚本 [规则 WORKFLOW]：确属有意的写法在上一行加 `# shellcheck disable=SCxxxx # 原因`；
  新工作流的权限逐项写注释说明用途（这条由评审把关）。两个仓库的每个工作流都登记在 `config/github-workflows.toml`
  （定时、用途、谁盯着）：新增、删除或改定时的同一改动里改它并运行 `python3 .github/scripts/github_workflows.py`，
  Home 按它读运行，失败、超时没跑和被停用都进运维事项。CI 只在 Linux 上跑审计测试，owner 也在 Mac 上跑，
  所以 private-check 里测试当真 shell 跑的步骤只用 GNU 与 BSD 工具都认的写法。
- 每个网页界面都有 `ui_check()`：构建产物配合成 API，在 Chromium 里按 1440 和 390 查无障碍、横向滚动与报错；
  页面要的 API 回答写进该界面的 `ui_check.json`，不连真实服务。新界面和新页面同时加进去 [规则 UI]。
- Tasks 的网页端与 Mac 端同步（见 `tasks/AGENTS.md`）：功能两端都有 [规则 TASKS-PARITY]，同一界面两端一起改 [规则 TASKS-UI-PARITY]；Mac 端界面只用自绘组件，不新增系统控件 [规则 MAC-CONTROLS]，悬停亮起的地方整块可点 [规则 MAC-HIT-AREA]，视图的初始状态不在 onAppear 里设 [规则 MAC-APPEAR-STATE]。
- 所有界面共用一套设计语言：网页控件出自组件库 `packages/ui-kit`（展示站 `ui/`），不新增浏览器自带的下拉框、日期框、
  勾选框和确认窗口 [规则 UI-KIT]；组件库缺的控件先加进组件库再用。应用里另画一份组件库已有的控件（自写按钮、菜单、
  弹层的 CSS）机器判断不了，由评审拒绝。
- 新应用用 `tools/new_app.py` 生成；`app.toml` 的 `[platform]` 写全横切能力（备份、第二副本、恢复演练、监控），
  不适用的写明豁免；每个 D1、R2 桶、Durable Object 类和 VPS 卷用 `[[platform.data]]` 登记它存什么、丢了会怎样、
  最多多大（[Data stores](docs/service-catalog.md#data-stores)）[规则 PLATFORM]。

## IDL 与合同

- Cloudflare owner API 遵循 [proto 规则与 HTTP APIs](proto/README.md#http-apis)：IDL、固定版本的工具链和手写运行时只在 `proto/`。
  使用共享转码器、类型化客户端和 wire JSON profile，不另写重复接口类型或默认 ProtoJSON。
- Node 外部依赖版本统一在根 pnpm catalog，Python 统一在根 pyproject/uv.lock，Go 统一在根 go.mod/go.sum；不新增成员锁文件
  [规则 DEPENDENCIES]。
  Node 26 与 Python 3.14 的解释器和 workspace 安装命令见 [依赖管理](docs/dependencies.md)。
- 生成代码不提交；安装与检查前脚本运行 `ensure.mjs`，Python 由构建后端生成。应用不自带 protobuf runtime；
  通过 `@ziyixi/proto/protobuf` 使用唯一版本。新增语言/包使用者更新对应的包级 Bazel 依赖。
- Access JWT、Origin、mutation CSRF 必须在转码器读取正文之前验证。机器接口有独立鉴权，不能隐式继承 owner 权限。
  个人 MCP 的两条运维连接各有自己的 Access audience，令牌互不通用。`/ops` 给无人值守的运维轮和修复运行（owner 或
  列出的 Access 服务令牌）：运维轮只能经 Home 跑 owner 批的运维策略为该事项给出的 T1 操作、提交 T2 提议，修复运行只
  读写已批准的修复（owner 批准，或按 owner 批的策略由 Home 批准；安全类与守护路径只由 owner 在 Home 上批），
  对 Home 不能自批的非安全类待 owner 事项只能不改代码地报「已解释」暂时放下，
  这是有界、可经 agent 模式随时收回的常设授权。`/ops-owner` 只认 owner，是 owner 委托给 LLM 的接口，只做收紧类
  指令和带指纹、一次性令牌的批准，放权类只在 Home 上做。
  Newsletter 保留外部 `ziyixi-protos`、wire JSON 和现有机器 HTTP 模型；其内部部署 drain API 使用应用文档中的版本化 JSON 合同。
  入仓不授权重写它的运行时或迁移全部接口到根 proto。它的 owner 只读接口 `newsletter.ui.v1` 是根 proto 的新包，由独立的控制台监听
  回答（[contracts/newsletter-ui-v1](contracts/newsletter-ui-v1/README.md)），不改变引擎接口。
- 更新用 `update_mask`，竞争动作用 `etag`，列表分页和有界索引读取；原因与 Google RPC Status 按 proto 规则。
  只有依赖失败是可重试 UNAVAILABLE，意外代码错误是 INTERNAL。
- 合同包含语义、生成 Schema、无依赖规则与 golden fixture，不放应用实现。[contracts README](contracts/README.md) 列明所有权。
  生成 Schema 不手改，legacy Schema/fixture 和冻结字节不改写；历史证据不是可随手删除的重复代码。
- Lean 合同（`contracts/*-v*/*.lean`，共用 `tools/bazel/lean/defs.bzl` 的 `lean_contract`）只写接口规则与证明、导出用例，
  不生成代码；实现手写，各自的测试读导出的用例；改规则开新版本 [规则 LEAN-CONTRACT]。删旧备份的代码都登记在
  [backup-retention-v1](contracts/backup-retention-v1/README.md) 的 `implementations.json`，其 `gate_test` 每次由各 app.toml
  生成事实证明前提成立；`exceptions.toml` 只减不增，修好缺口同提交删掉例外，不靠加例外放过新缺口。
  模型预算只在 Model Router 的 `settings/budget.json`，[model-budget-v1](contracts/model-budget-v1/README.md) 的 gate
  证明各调用方的上界之和不超过总额。
- Mail Hero 拥有 `mail.received.v1`。改 IDL 后运行 `proto` 的 `npm run schema`；改 payload 构建器后运行
  `mail-hero/worker` 的 `npm run contract:update`，同提交更新合同并让消费者检查通过。
  所有 fixture 的 event_id/message.id（含 legacy）唯一；重试复用冻结事件身份、目标与字节。
- 应用的 Ops 仅经同账户 service binding，不新增公共 HTTP 路由、不改默认 fetch/email/scheduled 行为。个人 MCP 的
  `/ops`、`/ops-owner` 是 Access 保护的运维入口，只转发到 Home 的 `OpsAgentApi`，由 Home 经各应用自己的 Ops 入口
  执行目录里的操作；VPS 应用没有可以从 Home 启动的操作。
  输出有界且无业务内容；shed 自动过期，不停止收件、解析、投递、重试或真实处理。
  会停止投递、处理、检查或采集的运行时暂停只作为 T2 操作：每次都带到期时间且不超过 app.toml 声明的上限，
  到期时间不晚于应用时钟即提前结束；改模式的操作（如 mailsort 的模式）不超过部署变量的上限。
  canary 不创建任务、摘要、提醒等业务副作用，不进入真实指标；Todofy 经 Router 调用当前邮件模型并记录合成结果。
- 旧 UI 的兼容回复必须让旧客户端明确提示刷新。旧 UI 兼容窗口已于 2026-12-11 关闭并删除
  （[历史](docs/history.md#owner-api-compatibility)）；新的兼容窗口同样不能提前删。

## 生产配置与发布

- 每个 Worker 的唯一生产来源是对应目录的 `wrangler.toml`，顶层即生产。
  不添加 `[env.*]`、`keep_vars` 或抢先被发现的其他 Wrangler 配置；测试配置放在测试旁 [规则 WRANGLER]。
- 应用运行时读取的设置值是数据，与代码分目录存放，合并后由各组自己的工作流直接发布，不等 main CI 与 Deploy；每组一个
  `:settings_check`（含 Lean 证明），上限仍写在代码里。只改这些目录的分支走快速通道、只跑这组检查，不带 handoff 文件，
  记录写在 PR 说明（[Settings](docs/ci-cd.md#settings)）。访问、权限与安全设置不算设置值，仍随代码走完整流程。
- 静态、非秘密、非个人配置提交进 Wrangler；个人值来自 GitHub secrets，只以 `--secrets-file` 注入 Worker secret。
  GitHub secrets 是 1Password 条目的副本：`config/github-secrets.toml` 列出每一个及其作用域，只由 Secrets sync 写入；
  改值改 1Password 条目（`tools/github-secrets/put.py`），不在 GitHub 上改，在 GitHub 上改的会被改回 [规则 SECRETS]。
  运维开关来自 GitHub variables，连同 BUILD_SHA 由各应用 deploy-vars 包装器校验并用 `--var` 注入；开关的生产值声明在
  `config/github-variables.toml`，在 GitHub 上改开关时同一改动里改它。线上实际运行的版本与开关由 Deploy state 记在
  `deploy-state` 分支，只由该工作流写（[期望与实际状态](docs/ci-cd.md#desired-and-observed-state)）。
  CI 只检查、构建并发布镜像（另把新版 Recall 扩展发布为 GitHub Release），不发布任何服务；
  全部 Worker、Home、网站与 VPS 服务由 Deploy 按 `deploy-state` 上的
  `desired.json`（main 的绿色运行与 `config/deploy.toml` 折叠而成，VPS 镜像按 digest 记录并核对来源）发布，落后就重试到收敛；
  VPS 的发布是 Deploy 推到镜像仓库并签名的一份清单，集群里的 [Flux](platform/flux/README.md) 自己取，只认本仓库 `main` 的签名；
  它一直重试，不自动退回旧版本。
  缺失/非法即拒绝；不能用普通 `wrangler deploy` 绕过包装器，否则未注入的 var 会被删除。
  部署变量是上限和硬停：应用可另存由操作目录写入的运行时状态，生效值取二者中更严格的一方；运行时状态只能收紧，
  从不解除或改写部署变量，恢复和维护仍依赖部署变量（[ops-v1 实现参考 §1](contracts/ops-v1/IMPLEMENTATION.md)）。
- 本地只用本地绑定与各应用 `.dev.vars`；D1 命令显式 `--local`，开发不得使用 `--remote`。
- 更新 `private/` gitlink 的父 PR 合并前，私有提交须已合入私有仓库的 `main`；生产作业拒绝不在其 `main` 上的私有提交。
  私有 PR 只在钉住它的父 PR 除 pin 任务外全绿后合并，含 `Private order`（用合并基点的公开文件检查这次私有提交）；它红了
  说明私有改动依赖本 PR 的公开部分，先把公开部分不带 gitlink 单独合进 main（[公开部分先合](docs/ci-cd.md#public-half-first)）。
  私有 PR 只用 `python3 tools/bazel/ci/merge_ready.py --private-pr <私有 PR> --pin-pr <钉住它的父 PR> --merge` 合并：
  它判定 `PRIVATE_MERGE_READY` 后只合并刚判定的那个 head，不另用网页或 API 合并。钉住之后只归档 handoff 的提交不用重新
  钉住；多出任何别的改动就得重新钉住、等 CI。
- 代理不以 owner 身份批准 PR、部署审核或保护规则，也不改仓库规则集、分支保护和环境保护；这些只由 owner 本人操作。
- 分支 head 完整通过 `CI gate` 后 squash 合并。main 已前进时跑 `python3 tools/bazel/ci/merge_ready.py <head>`：
  `MERGE_READY` 就直接合并该 head，不为追上 main 再合入重跑；`MERGE_MAIN_FIRST`（冲突，或两边改了同一文件）才合入 main
  一次、等绿后再问（[合并绿色分支](docs/ci-cd.md#merging-a-green-branch)）。main 对合并后的代码树跑累计计划、只发布通过的部分；
  合并者看含其提交的最新 main 运行，变红立即修。main 在代码树相同、分支运行与其 `CI gate` 成功、
  且计划基点等于 main 最近一次成功基点时复用分支结果，只重跑 `main_always` 检查；否则运行剩余计划，其中已合并 PR 的
  绿色运行在相同输入下通过的检查不重跑（`merged`）。
  回退开关是仓库变量 `CI_REUSE_MODE=sha`。Rebase 或追加提交后重跑受影响检查；pending、cancelled 不是 green。
  正式发布只走授权的 `main` Actions；PR 不接触生产凭据，各应用保留独立 concurrency group。
- 部署交付前等待同一 main SHA 的 `Personal cloud reconcile` 完成，核对 VPS、资源登记和
  `Require resolved infrastructure drift` 均通过；本次发布的 Worker 由发布它的 Deploy 或私有通道 job 当场核验（CI 不发布）。
  CI 之后的对账不比对 Worker，全部 Worker 在每日定时和手动 `check`/`repair` 时比对。
  较旧 SHA、被跳过的对账、等锁时 main 已前进而未比对的对账（基础设施与 VPS 写在摘要，Worker 写在选源日志）
  和单独的部署成功不证明当前无漂移。
  Home 期望配置变更时，它在下一个半小时的巡检里自己重新比对，约一分钟比完；核对检查时间与实际差异，不能靠关闭提醒验收。
- 发布只影响该应用及共享代码实际使用者，共享 Worker 发布配方（`//tools/cloud-release:worker_recipe`）除外：它变更时只真正发布
  金丝雀 Newsletter console，其余使用者先跑只读 check-only 预检，其他 Worker 部署等全部预检通过；提交 trailer 精确为
  `Release-All: true` 时改为发布全部 Worker。预检不运行共享部署/密钥脚本、动作步骤和探针，
  配置有可由发布更新的差异也照样通过（需人工处理的差异仍失败，Model Router 另跑只读的 owner 连接检查）：
  配方变更若改变其他 Worker 的部署内容，或触及金丝雀不走的路径（D1 迁移、无静态资源、一次发布两个 Worker 等，见
  [CI/CD](docs/ci-cd.md#what-runs)），必须带该 trailer，且写在落到 `main` 的提交（squash 合并即 squash 提交信息）的
  trailer 块里。更新 reachability 时同步守卫。Tasks 等待 Todofy；Watch 与 Home 等待 Tasks（Home 也等待其绑定的其他 Ops 服务）。
  Worker 配置变更前运行 hostname guard；显式、精确审核主机移除/接管，不覆盖其他 Worker 或 DNS。
- `infra/` 管理其声明范围内的 Access 与 D1/R2 存在性，不手改 dashboard。合入 main 的变更在 CI 通过、对账发现差异后由
  Infra auto apply 自动应用；删除、替换、移除或重建已在外部消失的对象时它停下，改由带 expect 的 gated Infra apply 处理。
  新增工作流 secret/variable 或应用个人/手工 secret 须同步接入 `tools/cloud-bootstrap --mode fresh`，shell 脚本不得硬编码个人证书 SHA-1 指纹，保持 0→1 自动重建一致 [规则 REBUILD-PARITY]。
  完整配置、CI 门禁和回退见 [CI/CD](docs/ci-cd.md)、[infra README](infra/README.md)。

## 应用入口与补充约束

- Mail Hero：[AGENTS](mail-hero/AGENTS.md)、[运行与恢复](mail-hero/docs/cloudflare-setup.md)；其有界读取、
  合成数据和隐私规则也适用于 Home。接管不能替代 Todofy 业务成功，清理不删除待处理数据来腾空间。
- Todofy：[开发约束](todofy/docs/dev-notes.md)、[网关合同](todofy/docs/gateway-contract.md)、[发布](todofy/docs/ci-cd.md)。
- Home：[架构约束](docs/architecture.md#home)、[设计](dashboard/docs/design.md)、[当前视图](dashboard/docs/design-v2.md)、
  [配额](dashboard/docs/limits.md)、[设置](dashboard/docs/setup.md)。不读取其他应用 D1/R2/代码；status、刷新、漂移有明确调用预算。
- Links：[AGENTS](links/AGENTS.md)、[设计](links/docs/design.md)。匿名重定向一次索引读取、零写入、不记录 key/目标。
- Watch：[AGENTS](watch/AGENTS.md)、[设计](watch/docs/design.md)。逐跳抓取政策、合成站点、内容不进通知；冻结 intent 幂等重试。
- Mailsort：[AGENTS](mailsort/AGENTS.md)、[设计](mailsort/docs/design.md)。只经 `gmail.ts` 的封闭操作表访问 Gmail，从不标记已读或删除邮件；owner 明确授权的一次性分级设置可删除旧自有标签；
  Gmail 授权只由 owner 本机写入，部署不碰；合成邮件与回环假服务，内容不进日志。
- Recall：[AGENTS](recall/AGENTS.md)、[设计](recall/docs/design.md)。只用合成页面，URL、标题与正文不进日志；三条机器路由各凭
  自己的令牌摘要，令牌由 owner 在设置里生成、只显示一次；归档由 recall 只增不删地写进 owner 的 Dropbox，
  布局与变更 feed 是 recall 拥有的公开合同 `recall-archive-v1`；Cloudflare 只留保留窗口内的正文和截图，且只在归档确认后移出。
- Model Router：[AGENTS](model-router/AGENTS.md)、[设计](model-router/docs/design.md)、[发布](model-router/docs/deployment.md)。
  Claude、Gemini 各共用一枚 API key，只留在 Router secrets；不进入 GitHub、客户端或 VPS。Codex 保留既有 VPS 订阅登录，Workers AI 使用 binding。
  应用只用根 proto，供应商协议留在 Router 与执行层。
- Website：[架构约束](docs/architecture.md#website)、[架构](website/docs/architecture.md)、[发布](website/docs/release.md)。
  只用静态访客路径，内容不提交；不绕过发布身份、门禁、验收与回退。
- Newsletter：[README](newsletter/README.md)。唯一的每日简报（Brief 已退役，见 [history](docs/history.md)）；保持独立镜像、VPS 状态目录与业务排空边界，
  镜像发布不等于服务器升级或发送成功。
  新包 `ghcr.io/ziyixi/todofy-newsletter` 由 monorepo Actions 创建/发布；不为旧 `newsletter` 包新增 monorepo Write 权限。
  现有 VPS 继续使用原镜像；切换必须符合任务授权并按 digest 验证。
- Storage：[README](storage/README.md)。共享 Dropbox 对象接口按应用命名空间隔离；供应商授权只由 Storage 持有，消费者只持自己的应用权限。
  保留已有文件与独立 Recall 归档：对象只经删除清单移出，先进命名空间回收站 14 天再删除，从不按时间删除，也不碰 Recall 归档；
  不把 VPS 缓存当作远端持久确认。备份副本的旧版本按规则全自动清理、不经 Home 逐次批准（owner 2026-12-14 决定，取代 2026-12-10
  与 2026-12-13 只限 `mail-hero-copies`、`kv-copies` 的做法）：`BACKUP_ROLLING_RETENTION` 列出除私有应用外的每个第二副本、
  `kv-copies`、`vps-copies` 与 `code-copies`。标准布局的由 Storage 自己出清单：保留最新 7 份完整备份和月度演练已证明的那份，
  只删比它更旧、且已过 2 天宽限的；代码备份同样由 Storage 出清单，另外不删仍被留下的运行清单引用的文件；Mail Hero 与
  KV 存储由所属应用按各自规则出清单（最新 7 份及演练已证明版本）；检查、回收站和宽限期不变。应用写在自己命名空间里的备份，只在 owner
  于 Storage 控制台打开该命名空间的清理开关后，由应用按同样规则出清单，且只能清理备份指针所在目录里的文件。其余命名空间什么都不删；
  Home 上没有逐次批准的清理操作，只留 owner 在 Home 上把回收站里的一批移回的 `restore_trash`。

长期边界与实现导航见 [architecture](docs/architecture.md)；迁移与回退背景见 [history](docs/history.md)。
执行应用命令时进入它自己的目录，不把根导航、AGENTS 或 HANDOFF 当成重复的配置来源。

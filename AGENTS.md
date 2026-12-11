# 协作与仓库规则

## 接手与授权

- 先读 [HANDOFF.md](HANDOFF.md)（静态说明）和相关的 `handoff/*.md`，再读目标应用的 README 和 AGENTS。目录入口见 [README](README.md)。
- 每个分支在自己的提交里维护一个 `handoff/<slug>.md`（slug 用泛称，开头写 `Branch:`、`Status:`、`Updated:`）：已完成、
  待完成、合并顺序、实测证据与上线后检查，写到没有聊天记录的人也能接手。只改本分支的文件，根 HANDOFF.md 只随流程或
  边界变化。进行中的分支尽早推送，分支 CI 不部署。
- 合并前最后一个提交把它移到 `docs/history/handoff/<日期>-<slug>.md`（`Status: merged`，放弃为 `abandoned`）；仍待 owner
  或自然运行验收的事项写成 `Branch: none`、`Status: follow-up` 的文件，做完同样归档。CI 拒绝描述已合并或已删除分支的文件。
  最新已验证发布以 main 的 `CI gate` 和同 SHA reconcile 为准，不写进 HANDOFF；不写 run ID 或 Worker version 账本。
- 设计请求只授权设计。读取个人内容、访问私有生产数据、写 VPS、部署、提交和推送须有当前任务的授权；不要扩大范围。
  可恢复的已授权工作自主完成，不重复索取已有授权。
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
  私有仓库自己的提交标题和分支名同样只用泛称。
- 邮件、网页、附件、链接和响应均不可信。只用合成 fixture；日志只记 ID、状态、计数与安全错误码。
- 区分本地检查、上传部署、公开 HTTP、消费者持久接管、外部业务成功与恢复验收；未做的检查不得写“通过”。
- 账户是 owner 授权的 Workers Paid（2026-11-24 起，含量按订阅账期计），各应用仍按 Workers Free 级的轻量预算设计，
  目标低成本。例外：Home 每轮巡检的出站调用按 Paid 设计（owner 2026-12-10 决定；每轮 ≤60、刷新 ≤32），但调用其他
  Worker 每轮仍 ≤30 次（Cloudflare 每个请求最多 32 次 Worker 调用）。未经 owner 明确授权不引入新的收费产品。
  含量和免费额度按账户共享，预算提醒不是账单硬上限。
- 不修改根域现有 MX/TXT/DKIM、专用收信设置、源邮箱转发或仓库外资源来完成无关工作。

## 服务隔离与共享代码

- Cloudflare 应用各自拥有代码、资源和发布；模型供应商凭据统一由 Model Router 持有。Newsletter 仍是独立 VPS 容器服务，不改成 Worker。
  Brief 已于 2026-10-28 按 owner 决定退役（代码已删除，Cloudflare 资源按 HANDOFF 步骤下线）；它的来源采集并入 Newsletter 的研究员，
  Newsletter 是唯一的每日简报。
- 应用从不互相导入代码、配置或测试工具。允许共享的只有 `contracts/`、`proto/`、`packages/`；
  `tools/` 只供测试、构建、部署脚本和应用自己 `tools/` 下的 owner 本机工具使用，生产源码与包不得导入应用或这些工具。
  各工具的共享配置（如 Worker 的 TypeScript 选项 `tools/config/tsconfig.worker.json`）放 `tools/config/`，应用的 tsconfig
  用 `extends` 继承它、只写自己的 include/exclude，不再逐字复制。每个 tsconfig（连同所继承的）至少打开两个基础
  配置共有的严格选项，`.github/scripts/test_tsconfig_strictness.py` 只放过 `tsconfig_strictness_baseline.json` 里
  仍缺的项（只减不增），新项目从底线起步。ESLint 规则只在 `tools/config/eslint.mjs` 的预设里
  （`worker`、`web`、`scripts`）：应用的 `eslint.config.js` 只导入这个预设模块，两个应用都要的规则加进预设，不在应用里各写一份；
  ESLint 及其插件只装在根 `package.json`（网站除外），应用的 `package.json` 不列。
  每个 TS/JS 文件都要落在某个 `eslint.config.js` 之下：`.github/scripts/test_lint_coverage.py` 只放过
  `lint_coverage_baseline.json` 里仍待接入的目录（现已清空），新目录不能加入名单；共享包用 `package_lint`，部署脚本与
  工具目录用 `scripts_lint`。
  旧代码的 lint 问题冻结在包的 `eslint-suppressions.json`（按文件、规则计数）：只许减少，新代码不得增加；修完用
  `ESLINT_SUPPRESSIONS=prune bazel run //<包>:lint` 降低计数。`ESLINT_SUPPRESSIONS=all` 只在新开规则或新接入包时用，
  不用它放过新问题。
  体量与复杂度有上限，TS/JS 与 Python 同一把尺：函数圈复杂度 ≤20、位置参数 ≤5；TS/JS 另有嵌套 ≤4、文件 ≤1000 行、
  函数 ≤120 行（测试文件的函数长度与回调嵌套不限），Python 另有函数 ≤80 条语句。超了就拆，不加禁用注释绕过；
  旧代码的超限已冻结在上面两份台账里。
  TS/JS 的排版只由 Prettier（根 `.prettierrc.yaml`，网站用自己的）决定，每个 lint 测试都检查，不手调格式；
  `pnpm format` 或 `PRETTIER=write bazel run //<包>:lint` 改写。生成器逐字节核对的整份文件列进 `.prettierignore`，
  生成在字面量或顶层语句里的区段带 `// prettier-ignore`（`tools/service-catalog/catalog.py` 的做法）。
  CSS 同样只由 Prettier 排版，颜色只用 `@ziyixi/ui-tokens` 的令牌（十六进制、颜色名和颜色函数只在
  `packages/ui-tokens/src/tokens.css`），不写 `!important`；`//tools/css:check` 检查全部 CSS，旧问题冻结在
  `tools/css/stylelint_baseline.json`，只许减少。
  Python 风格只在 `tools/config/ruff.toml`：其他 ruff 配置都 `extend` 它（Newsletter 保留自己更严的一份），带
  `requires-python` 的 pyproject 自己写 `target-version`（否则 Ruff 按 3.14 排版，旧解释器读不了）。每个 .py 都要
  `ruff format` 过、`ruff check` 的计数不超过 `.github/scripts/python_lint_baseline.json`（`test_python_lint.py` 与各
  `ruff_test` 都按它判）；修完用 `--write-baseline` 降低，不用它放过新问题。
  类型检查用 `tools/config/mypy.ini`（Newsletter 保留自己的 mypy_test）：每个函数都写类型标注（`test_*.py`、`conftest.py`
  的测试函数除外），标注过的函数体按类型检查；`.github/scripts/test_python_types.py` 按文件、错误码计数，不超过
  `python_types_baseline.json`。
  工作流、复合 action 与 shell 脚本由 `.github/scripts/test_workflow_lint.py` 检查：actionlint 与 ShellCheck 必须零问题
  （确属有意的写法在上一行加 `# shellcheck disable=SCxxxx # 原因`），zizmor 安全审计按文件、审计项计数不超过
  `workflow_lint_baseline.json`；新工作流的权限逐项写注释说明用途。
- 第二个应用需要同一段代码时，把它移进 `packages/`（运行时）或 `tools/`（测试、构建、部署），不再复制；评审拒绝第三份副本。
  `.github/scripts/test_shared_code.py` 按应用统计与其他应用逐词相同的代码行，超过基线 `shared_code_baseline.json`
  20 行以上即失败，并要求 BUILD 标签不指向其他应用、共享代码不指向应用；去掉副本的改动用 `--write-baseline` 记下新基线。
- target 只对需要它的包可见（`//<app>:__subpackages__`、`//packages:__subpackages__`、`:__pkg__`）；`//visibility:public`
  只留给私有仓库引用的标签（package_group 不能指向另一个仓库）和确实人人都用的目标。`.github/scripts/test_visibility.py`
  按 owner 统计 BUILD/.bzl 里的 `//visibility:public`，超过 `visibility_baseline.json` 的上限即失败（增加要说明理由）；
  减少照常通过，用 `--write-baseline` 降低上限记下收获（精确相等会让两个各自收窄的分支合并后 main 变红）。
- `packages/<name>` 以 `workspace:*` 写进使用者的 package.json，依赖由根 `pnpm-lock.yaml` 锁定，编译进各应用；不是独立服务。
  `edge-auth` 保持零运行时依赖，不在应用里复制 JWT、CSRF 或私有响应头实现。VPS 上的 Python 服务核对 Access 断言只是配置
  维护中的 PyJWT，两者共用 `packages/py-access`（Codex 网关核对机器断言，Newsletter 控制台监听核对 owner 身份断言，都不比对邮箱）；owner 邮箱匹配只在 edge-auth。
- Cookie、token 来源、邮箱匹配、nbf、开发绕过、密钥派生和错误映射属于应用行为；改前核对
  [edge-auth SPEC §4、§5.4](packages/edge-auth/SPEC.md)。
- 包、生成代码和使用者在 `BUILD.bazel` 声明实际依赖；CI 通过 Bazel 图选择受影响检查和发布，不维护另一份路径映射。
  应用根提供同名发布产物、公开 `:check`、`:config` 和 `:release`；子目录实现目标保持应用内可见。
  各层保留本目录的主要入口；更深层源码、测试和脚本的实现 target 放在所属子目录的 BUILD，父层通过明确依赖聚合。
  文档只有被构建或检查实际读取时才进入相应闭包。说明见 [Bazel](docs/bazel.md) 和 [CI/CD](docs/ci-cd.md)。

## IDL 与合同

- Cloudflare owner API 遵循 [proto 规则与 HTTP APIs](proto/README.md#http-apis)：IDL、固定版本的工具链和手写运行时只在 `proto/`。
  使用共享转码器、类型化客户端和 wire JSON profile，不另写重复接口类型或默认 ProtoJSON。
- Node 外部依赖版本统一在根 pnpm catalog，Python 统一在根 pyproject/uv.lock，Go 统一在根 go.mod/go.sum；不新增成员锁文件。
  Node 26 与 Python 3.14 的解释器和 workspace 安装命令见 [依赖管理](docs/dependencies.md)。
- 生成代码不提交；安装与检查前脚本运行 `ensure.mjs`，Python 由构建后端生成。应用不自带 protobuf runtime；
  通过 `@ziyixi/proto/protobuf` 使用唯一版本。新增语言/包使用者更新对应的包级 Bazel 依赖。
- Access JWT、Origin、mutation CSRF 必须在转码器读取正文之前验证。机器接口有独立鉴权，不能隐式继承 owner 权限。
  个人 MCP 的两条运维连接各有自己的 Access audience，令牌互不通用。`/ops` 给无人值守的运维轮和修复运行（owner 或
  列出的 Access 服务令牌）：运维轮只能经 Home 跑 owner 批的运维策略为该事项给出的 T1 操作、提交 T2 提议，修复运行只
  读写已批准的修复（owner 批准，或按 owner 批的策略由 Home 批准；安全类与守护路径只由 owner 在 Home 上批），
  这是有界、可经 agent 模式随时收回的常设授权。`/ops-owner` 只认 owner，是 owner 委托给 LLM 的接口，只做收紧类
  指令和带指纹、一次性令牌的批准，放权类只在 Home 上做。
  Newsletter 保留外部 `ziyixi-protos`、wire JSON 和现有机器 HTTP 模型；其内部部署 drain API 使用应用文档中的版本化 JSON 合同。
  入仓不授权重写它的运行时或迁移全部接口到根 proto。它的 owner 只读接口 `newsletter.ui.v1` 是根 proto 的新包，由独立的控制台监听
  回答（[contracts/newsletter-ui-v1](contracts/newsletter-ui-v1/README.md)），不改变引擎接口。
- 更新用 `update_mask`，竞争动作用 `etag`，列表分页和有界索引读取；原因与 Google RPC Status 按 proto 规则。
  只有依赖失败是可重试 UNAVAILABLE，意外代码错误是 INTERNAL。
- 合同包含语义、生成 Schema、无依赖规则与 golden fixture，不放应用实现。[contracts README](contracts/README.md) 列明所有权。
  生成 Schema 不手改，legacy Schema/fixture 和冻结字节不改写；历史证据不是可随手删除的重复代码。
- Lean 合同（`contracts/*-v1/*.lean`，共用 `tools/bazel/lean/defs.bzl` 的 `lean_contract`）只写接口规则与证明、导出用例，
  不生成代码；实现手写，各自的测试读导出的用例。删旧备份的代码都登记在
  [backup-retention-v1](contracts/backup-retention-v1/README.md) 的 `implementations.json`，其 `gate_test` 每次由各 app.toml
  生成事实证明前提成立；`exceptions.toml` 只减不增，修好缺口同提交删掉例外，不靠加例外放过新缺口。
  模型预算只在 Model Router 的 `worker/src/budget.json`，[model-budget-v1](contracts/model-budget-v1/README.md) 的 gate
  证明各调用方的上界之和不超过总额。
- Mail Hero 拥有 `mail.received.v1`。改 IDL 后运行 `proto` 的 `npm run schema`；改 payload 构建器后运行
  `mail-hero/cloudflare` 的 `npm run contract:update`，同提交更新合同并让消费者检查通过。
  所有 fixture 的 event_id/message.id（含 legacy）唯一；重试复用冻结事件身份、目标与字节。
- 应用的 Ops 仅经同账户 service binding，不新增公共 HTTP 路由、不改默认 fetch/email/scheduled 行为。个人 MCP 的
  `/ops`、`/ops-owner` 是 Access 保护的运维入口，只转发到 Home 的 `OpsAgentApi`，由 Home 执行目录里的操作：Cloudflare
  应用的经各自的 Ops 入口，VPS 应用（Newsletter）的经部署守护进程的签名 `platform.ops.v1` 方法，签名密钥只在 HomeState、
  不进备份。
  输出有界且无业务内容；shed 自动过期，不停止收件、解析、投递、重试或真实处理。
  会停止投递、处理、检查或采集的运行时暂停只作为 T2 操作：每次都带到期时间且不超过 app.toml 声明的上限，
  到期时间不晚于应用时钟即提前结束；改模式的操作（如 mailsort 的模式）不超过部署变量的上限。
  canary 不创建任务、摘要、提醒等业务副作用，不进入真实指标；Todofy 经 Router 调用当前邮件模型并记录合成结果。
- 旧 UI 的兼容回复必须让旧客户端明确提示刷新。旧 UI 兼容窗口已于 2026-12-11 关闭并删除
  （[历史](docs/history.md#owner-api-compatibility)）；新的兼容窗口同样不能提前删。

## 生产配置与发布

- 每个 Worker 的唯一生产来源是对应目录的 `wrangler.toml`，顶层即生产。
  不添加 `[env.*]`、`keep_vars` 或抢先被发现的其他 Wrangler 配置；测试配置放在测试旁。
- 静态、非秘密、非个人配置提交进 Wrangler；个人值来自 GitHub secrets，只以 `--secrets-file` 注入 Worker secret。
  运维开关来自 GitHub variables，连同 BUILD_SHA 由各应用 deploy-vars 包装器校验并用 `--var` 注入。
  缺失/非法即拒绝；不能用普通 `wrangler deploy` 绕过包装器，否则未注入的 var 会被删除。
  部署变量是上限和硬停：应用可另存由操作目录写入的运行时状态，生效值取二者中更严格的一方；运行时状态只能收紧，
  从不解除或改写部署变量，恢复和维护仍依赖部署变量（[ops-v1 实现参考 §1](contracts/ops-v1/IMPLEMENTATION.md)）。
- 本地只用本地绑定与各应用 `.dev.vars`；D1 命令显式 `--local`，开发不得使用 `--remote`。
- 更新 `private/` gitlink 的父 PR 合并前，私有提交须已合入私有仓库的 `main`；生产作业拒绝不在其 `main` 上的私有提交。
- 代理不以 owner 身份批准 PR、部署审核或保护规则，也不改仓库规则集、分支保护和环境保护；这些只由 owner 本人操作。
- 分支完整通过 `CI gate` 后合并；main 的代码树须与该绿色分支运行相同。main 在代码树相同、分支运行与其 `CI gate` 成功、
  且计划基点等于 main 最近一次成功基点时复用分支结果，只重跑 `main_always` 检查；否则运行剩余计划。
  回退开关是仓库变量 `CI_REUSE_MODE=sha`。Rebase 或追加提交后重跑受影响检查；pending、cancelled 不是 green。
  正式发布只走授权的 `main` Actions；PR 不接触生产凭据，各应用保留独立 concurrency group。
- 部署交付前等待同一 main SHA 的 `Personal cloud reconcile` 完成，核对 VPS、资源登记和
  `Require resolved infrastructure drift` 均通过；本次发布的 Worker 由 CI 各自的发布 job 当场核验。
  CI 之后的对账不比对 Worker，全部 Worker 在每日定时和手动 `check`/`repair` 时比对。
  较旧 SHA、被跳过的对账和单独的部署成功不证明当前无漂移。
  Home 期望配置变更时，推进现有 Cloudflare 刷新直到新一轮检查完成；核对检查时间与实际差异，不能靠关闭提醒验收。
- 发布只影响该应用及共享代码实际使用者，共享 Worker 发布配方（`//tools/cloud-release:worker_recipe`）除外：它变更时只真正发布
  金丝雀 Newsletter console，其余使用者先跑只读 check-only 预检，其他 Worker 部署等全部预检通过；提交 trailer 精确为
  `Release-All: true` 时改为发布全部 Worker。预检不运行共享部署/密钥脚本、动作步骤和探针，
  配置有可由发布更新的差异也照样通过（需人工处理的差异仍失败，Model Router 另跑只读的 owner 连接检查）：
  配方变更若改变其他 Worker 的部署内容，或触及金丝雀不走的路径（D1 迁移、无静态资源、Todofy 与 Website relay 等，见
  [CI/CD](docs/ci-cd.md#what-runs)），必须带该 trailer，且写在落到 `main` 的提交（squash 合并即 squash 提交信息）的
  trailer 块里。更新 reachability 时同步守卫。Tasks 等待 Todofy；Watch 与 Home 等待 Tasks（Home 也等待其绑定的其他 Ops 服务）。
  Worker 配置变更前运行 hostname guard；显式、精确审核主机移除/接管，不覆盖其他 Worker 或 DNS。
- `infra/` 管理其声明范围内的 Access 与 D1/R2 存在性，变更走 gated Infra apply，不手改 dashboard。
  完整配置、CI 门禁和回退见 [CI/CD](docs/ci-cd.md)、[infra README](infra/README.md)。

## 应用入口与补充约束

- Mail Hero：[AGENTS](mail-hero/AGENTS.md)、[运行与恢复](mail-hero/docs/cloudflare-setup.md)；其 Free 级预算、有界读取、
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
  保留已有文件与独立 Recall 归档：对象只经所属应用发布、在 Home 上由 owner 批准执行的删除清单移出，先进命名空间回收站 14 天再删除，
  从不按时间删除，也不碰 Recall 归档；不把 VPS 缓存当作远端持久确认。唯一不经 Home 逐次批准的是 `BACKUP_ROLLING_RETENTION`
  列出的命名空间（owner 2026-12-10 决定，只有 Mail Hero 第二副本只留最新 7 份快照）：由应用自己经 BackupObjects `retire`
  发起同一清理，检查、回收站和宽限期不变。

长期边界与实现导航见 [architecture](docs/architecture.md)；迁移与回退背景见 [history](docs/history.md)。
执行应用命令时进入它自己的目录，不把根导航、AGENTS 或 HANDOFF 当成重复的配置来源。

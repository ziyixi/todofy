# Home

个人云的私人首页，提供服务入口、流程状态、Cloudflare 用量/漂移和运维操作。它通过各应用的内容无关 Ops
接口、配置清单和平台元数据观察状态，不读取邮件、任务正文或其他应用数据库。

```sh
bazel test //dashboard:check
bazel build //dashboard
```

## 页面

- 总览：整个系统一屏看完。东西从哪来、经过哪些应用、变成什么，每个应用最近 14 天的状态，以及模型费用、额度、发布和备份；点哪里就打开哪里的细节（[设计 §22](docs/design.md#22-the-overview)）。
- 发布：最新一次提交走到哪了，两周里谁在什么时候上线、从合并到上线用了多久，以及每个应用在跑的版本（[设计 §4.4](docs/design.md#44-production-ledger-for-发布)）。
- 事项：一件事项从发现到关闭走到哪一步、两周里每个应用出过什么事、等你决定的排在最前的事项列表；点一条看证据、修复方案和你的决定。开关、Agent 最近的处理和提醒在「明细」里（[设计 §19](docs/design.md#19-homes-pages)）。
- 应用：每个应用两周的状态和发布画在一张图上；点名字进它的一页，旁边的列表直接换到别的应用。一页里有它两周的经过，和操作（含降载和金丝雀）、信号、用量、历史事项、备份；个人控制台一页另有通行密钥。
- 用量：每项额度用了多少、今天的请求是谁的、每天的请求；点开看每项的历史和预测，下面是预期用量窗口（[设计 §20](docs/design.md#20-usage-history)），以及 Worker/D1/DO/R2 清单和配置差异。
- 备份：各应用自己报告的最近一次完整备份、第二副本和读回校验画在一条时间轴上，Home 自己的备份也在里面。
- 流程：每条流程走到哪一段、每段现在怎样、一封测试邮件走完要多久；点一段看它的来源、状态和下一步操作。
- 请求追踪：一个请求经过哪些服务、每步多久、有没有出错（[设计 §6.2](docs/design.md#62-requests)）。
- 后台任务：各应用声明的定时任务最近七天每次怎样、下一次在什么时候（[设计 §19](docs/design.md#19-homes-pages)）。
- 定时任务、约定：助理自己的定时运行和你与它的约定，都存在 Personal MCP，这里只看不改（[设计 §6.1](docs/design.md#61-the-assistants-records)）。

每日配置检查比较已提交期望与实际资源；账户操作历史单独显示，不冒充当前漂移。关闭提醒不会修复差异，新事件
仍可提醒。网站可访问与内容同步状态独立；VPS 状态来自 Fleet，模型请求统计链接到 Router。

## 后台与边界

有界的 HomeState 作业汇集 Ops、共享用量、公开探针、配置差异和合成 canary，并整理成当前告警，显示在「事项 › 提醒」，
也供个人 MCP 读取；Home 不在 Tasks 建任务。同一批告警也投影进 HomeState 的事项收件箱和审计表
（[设计 §11](docs/design.md)），agent 和助理经 OpsAgentApi、owner 经「事项」页处理它们（[设计 §19](docs/design.md#19-homes-pages)）。HomeState 每天把自己的表备份到自己的 R2 桶，只能恢复到空的存储。HomeState 还保存 owner 的通行密钥（WebAuthn，[设计 §18](docs/design.md#18-passkeys)），只在部署变量打开的登记窗口内登记（「应用 › 个人控制台」页），备份不含它们；Home 上批准方案、调高开关、清除事件、解除降载、切换用量方案、撤销改动、关闭或搁置安全类与严重事项、登记新的通行密钥都要用它验证，最后一个通行密钥不能移除。Canary 验证 Mail Hero 投递到 Todofy 的处理链，不代表源邮箱转发、
Email Routing 或 MIME 收件已验证。没有私有内容进入 Home 或通知。

服务/流/资源来自现有清单与 Wrangler 配置。前端不维护主机名副本。降载只调用应用声明支持的能力，并保留自动
到期；它不会停收件或替应用修改业务开关。

- [当前视图和 API](docs/design-v2.md)、[存储/后台边界](docs/design.md)
- [设置与运维](docs/setup.md)、[备份与恢复](docs/backup.md)、[额度口径](docs/limits.md)、[验收记录](docs/verification.md)
- [根 CI/CD](../docs/ci-cd.md)、[服务清单](../docs/service-catalog.md)

发布使用已检查的完整产物，在依赖服务就绪后上传；必须核对同一 main SHA 的 Personal cloud reconcile。
交互式开发保持本地绑定，构建、类型、单元和真实 workerd 检查都由 Bazel 入口执行。

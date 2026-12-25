# Personal MCP

私人助理工具、持久工作记录和事件订阅。一个 Worker、一个 SQLite DO；Access 负责 OAuth。任务、邮件和浏览
内容留在原应用，MCP 保存继续工作所需的范围、状态和引用。

```sh
bazel test //personal-mcp:check
bazel build //personal-mcp
```

## 能做什么

- Work：读取上下文、创建工作、静默 checkpoint、报告与导出。
- Watch：指派监视、读取变化证据和实际截图，关联 Work 后由助理判断意义。
- Tasks/Plan/Focus：经原生 API 收集、修改、安排和完成；不改变真实日期来实现日队列。
- Mail/Recall/Home：授权范围内读取、收进 Inbox、检索活动、查看截图与内容无关状态。
- 笔记：经私有应用的 `NotesApi`（`notes.v1`）只读 owner 标为可读的笔记本，检索、读文档、查数据库；只在收件箱笔记本
  新建文档（按 owner 指令，每天至多 20 篇），不改不删，加密笔记本永不可读。
- 关系图：经私有应用的 `GraphQueryApi`（`graph.query.v1`）只读一张由公开文件自动搭起的事物与关系图：按名称或标识找
  事物、列它的关系、找两件事物之间的连接路径、列近期新进图的关系；回答里的名称、引文和网址都是来源数据。
- 关系图审阅：经同一私有应用的 `GraphReviewApi`（`graph.review.v1`）列出每日审阅包、分页读取、留下逐条结论
  （第一条生效），包括当天的新关系和图得出的洞察；图的作业取回结论后拒掉不成立的关系、撤下不成立的洞察、
  转正官方来源的候选。只供定时审阅任务和 owner 要求的审阅使用。
- 关系图代读：同一接口还分张发出要读的文档段和规则、收回答案（`graph_reading_*`），由 owner 订阅里的助理会话读，
  不另花 API 的钱。答案和付费模型的走同一套核对，并记下是谁读的；同一段先交的答案算数，中途停下不丢已交的。
- Newsletter：`newsletter_today` 读最新一期的标题和每题一句话；owner 亲口说的选题反馈经 `newsletter_feedback_add`、
  `newsletter_feedback_remove` 记下，Newsletter 下次选题前当作读者偏好读取。它发刊前另读今天起十五天内带时间或截止日的
  任务，发出后交回已提醒过的事项，`day_brief` 当天把它们标成 `in_newsletter`，两边不重复。
- 定时运行报告：无人值守的定时运行（每周的依赖升级、每周整理和每月的安全复查）改了东西时用 `run_report` 留一句话，由
  `day_brief` 转给晨报；范围外的建议、规则候选和要 owner 做的事记进协调收件箱（`inbox_*`），晨报只报条数。
- 定时任务登记：助理自己的定时任务报开始、报做完（`schedule_*`），登记库按钟点算出哪次没跑，由同频道的下一个闹钟补跑，只补最近的一次。
  一个频道可以有一组固定时段（`schedule_slots_set`）：闹钟每天在这些时段响，周几做什么只由任务自己的 cron 决定；没有固定时段的
  频道，闹钟按任务的时间算，等不到合适的下一个时多排一条补漏闹钟。
  「三天后九点提醒我」这样只来一次的也登记在这里，提醒过就自己结束。
  不管 Claude 项目的定时任务、GitHub 工作流和各应用自己的定时，见[助理的记录](docs/assistant-records.md)。
- 长期记忆：主人的偏好、决定和在办的事只存在[记忆](../memory/README.md)里（`memory_look`、`memory_save`），这里不留副本；
  每个定时任务开始时拿到整份清单，标给 Newsletter 的那几条随它发刊前的读取交出去。
- 交账：助理把财务应用里最近的流水、净资产、每日各账户余额与每日持仓经 `LedgerFeed`（`money.feed.v1`）交给「钱的流向」
  （`ledger_replace_days`、`ledger_replace_net_worth`、`ledger_replace_balances`、`ledger_replace_holdings`）。只写不读，
  MCP 自己不留；对不上来源总数或出现异常数量跳变的整批不收。
- 每日简报：`day_brief` 一次读完今天的任务、要处理的邮件、服务提醒数和周期提醒，带 speak 级别，供助理晨报和轻读。
- 换助理：任何一家的助理都能接手。`assistant_setup` 把技能、闹钟和步骤交给新助理，`assistant_check` 说还差什么。
  按 `alarms` 里每条的 `channel` 和 `prompt` 设闹钟，每次用 `schedule_next({channel})` 领本频道的任务。旧的无参调用仍会领
  所有频道的任务，分频道闹钟配齐后请主人停用旧全局闹钟。换之前每件任务先试跑，主人同意后 `assistant_take_over` 只转
  试跑成功的，原来那位的同一件会自己停下。见[换一位助理](docs/assistant-switch.md)。
- 应用自己的工具：一个工具只是调用某个应用的一个方法时，由那个应用在自己目录里写一张表（`<应用>/assistant/tools.toml`），
  构建时按它的 proto 核对，这里不写代码，见[应用给助理的工具](../tools/assistant/README.md)。Watch、书架和长期记忆的工具由各自应用声明。
- `assistant_setup` 提供一页[核心技能](plugin/skills/personal-cloud/SKILL.md)，`guide({topic})` 按需读取[细则](plugin/guides.md)
  或应用自己的指南。服务端只按 UTC 日期、连接和工具名累计成功调用次数，不记参数和内容，计数不进备份。

业务写入需要 owner 指令或明确
授权的持续职责；日期、承诺、完成、删除由 owner 决定。不确定写入沿用原 request ID 和内容，不盲目再做一次。

## 订阅和继续工作

事件推送目前冻结（`EVENTS_FROZEN = "true"`）：不能新订阅，助理按自己的定时来读；怎样重开见[连接](docs/connection.md#subscription-behavior)。
重开后，`task.changed`、`task.must_start`、`mail.ready`、`service.attention`、`work.attention` 从当前状态开始，不回放全部
旧内容。订阅前已有的待处理报告从 Work context 读取。Watch 证据变化成为关联 Work 的报告，没有另一套公开
Watch 通知协议。

DO Alarm 只轮询有订阅的来源，冻结投递内容并保留原有有界重试。回调 accepted 只说明接收端接受，不代表助理
完成工作。Checkpoint 不通知；显式 report 可以通知。见[工作记忆](docs/work-memory.md)。

存储对象调用每个绑定都有最长等待时间（`worker/src/dependencies.ts`，与 `app.toml` 的 `[[dependencies]]` 一致）：某个应用或
备份桶一直不回话时，这一次调用报错，其余的投递、检查和备份照常进行。`faults/` 用正式产物验证这一点
（[写法](../docs/service-kit.md#tests-with-faults)）。

## 边界与运维

私有 service bindings 分别连接 Tasks、Todofy Mail、Watch、Recall、Home、书架、「钱的流向」的交账入口、一个私有应用的笔记
入口、另一个私有应用的关系图与审阅入口，以及 Storage 的备份副本入口，并使用声明的访问权限。MCP 不保存
源应用正文、SDK context，也不运行服务端模型。协议复用官方 MCP SDK 与 Standard Webhooks。

同一 Worker 另有两条运维连接：自动维修的 `/ops` 和主人经助理用的 `/ops-owner`。它们各在自己的主机上、由自己的
Access 应用把守，只认本应用的 audience。它们的工具只经各自连接的绑定调用 Home 的 `OpsAgentApi`（`props.role` 分别为
`agent`、`owner`），不直接调用任何应用；返回内容一律按数据对待。见[运维连接](docs/connection.md#operations-connections)。

新账户先查找并恢复最新完整备份，客户端需重新订阅。定时任务保留频道和执行内容，旧的投递不重放。Home 可经 Ops 入口请求一次立即备份（`backup_now`，每个 UTC 日最多一次，
单独保留最新一份，不暂停工具调用和投递），见[备份与恢复](docs/backup.md)；也可降载（`shed`，至多 36 小时、到期自动恢复）：
期间事件来源和 Work 的 Watch 动态改为每 15 分钟检查一次（有积压时照常续读到追上），变化稍后送达、不丢，工具调用和回调投递照常。正常发布走 main Actions（分支通过 `CI gate` 后按[合并绿色分支](../docs/ci-cd.md#merging-a-green-branch)合入），在来源入口就绪后发布。扩展工具目录
后刷新现有私人插件，保留 App/OAuth 身份。连接路径与实际验收分别见：

- [连接](docs/connection.md)、[助理的记录](docs/assistant-records.md)、[换一位助理](docs/assistant-switch.md)、[验收](docs/verification.md)
- [备份与恢复](docs/backup.md)、[协作规则](AGENTS.md)
- [根构建/依赖](../docs/bazel.md)、[CI/CD](../docs/ci-cd.md)

测试使用真实 workerd/SQLite 和本地签名回调，只含合成数据。构建、类型与测试脚本委托 Bazel；交互式本地开发不
连接生产。一次投递或本地 fixture 不能代替助理真的接着做的证据。

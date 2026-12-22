# Dashboard 状态与操作

Home 汇总服务状态和提醒；Fleet 核对 VPS 的进程、发布版本与观测时间。遇到异常先看具体服务、检查时间和下一步操作。

## Newsletter

运行健康、最近发送记录和历史待核对记录分别显示。Home 与 Fleet 只显示计数；每次运行停在哪里、为什么、投递结果、
期刊正文与思源存档的状态，在 Newsletter 控制台按 Newsletter 自己的 SQLite 记录查看（思源里的只是存档）。
Home 的「Newsletter 引擎」行和流程阶段、Fleet 的 Newsletter 区域都链接到控制台。

| 状态 | 含义与操作 |
| --- | --- |
| 进程正常、队列为空 | 当前服务在运行，不证明每一条历史操作已经完成 |
| 邮件服务已接管 | 最近发送记录收到 provider 的接管回执；最终到达收件箱仍需邮箱端确认 |
| 发送被拒绝 | 在 Newsletter 控制台这一期的投递记录中查看错误码，处理发送配置后再按业务流程重试 |
| 投递逾期（警告） | 没有投递记录、洛杉矶时间 09:30 后当天仍没有接管记录，或结果未确认超过 2.5 小时；在控制台的运行页查看最近一次运行停在哪个节点 |
| 可能有副作用的待核对记录（警告） | 邮件投递或采编记录缺少确定结果；先在控制台核对投递，再核对实际邮件，避免直接重发 |
| 其余待核对记录（提示） | 只有运行中断或工作流步骤缺少结果；计数保留显示，不形成提醒 |
| 暂停、不可达或观测过旧 | 按 Fleet 的发布与运行状态处理，刷新取得新的回执 |

已收到邮件可以与历史待核对记录同时存在。页面保留各类数量，提醒可以关闭。
关闭仅记录 owner 已处理这次提醒，保留原业务状态，也不会重发邮件。

每日任务 06:00（洛杉矶）开始，运行预算 2 小时，07:00–20:00 每小时再看一次：接续未完成的发送，没有产出刊期就重新跑。
当天的投递期限是 09:30；09:30 之前判断前一天。按洛杉矶的日历日期比较，夏令时不影响。发送被拒绝时只显示拒绝提醒。
历史待核对记录不使 Newsletter 变为降级。

Newsletter 为首次观察到的待核对记录分配单调递增的 `unknown_revision`；最近发送记录的时间是该记录的更新时间。
Home 用该批次识别可能有副作用的提醒：同一批记录重复出现或数量减少，不会重新打开已经关闭的提醒；
出现新的记录才形成新批次。批次覆盖所有类别，所以新的工作流步骤记录也会重新打开它，宁可多提醒一次。
`newsletter_unknown` 只是提示，不形成 Home 提醒。

## 按服务延后后台工作

在 Home 打开具体服务的页面，在「延后后台任务」里点“延后 24 小时”或“恢复”。只影响这个服务，页面同时显示目标与实际回执。
下发失败时处理显示的原因；下一次巡检会重试。没有回执时，不能认为设置已经执行。

| 服务 | 延后的工作 | 继续执行 |
| --- | --- | --- |
| Mail Hero | 原件对账、保留期清理和金丝雀清理，每项最多延后 48 小时 | 收件、解析、投递、重试 |
| Todofy | 新一轮每日备份、过期数据清理和趋势统计；清理与统计最多延后 72 小时 | 邮件处理、进行中的备份；备份过旧时仍启动备份 |
| Watch | 定时网页检查间隔延长到至少一天，延后每日维护扫描 | 手动检查、变化确认与通知 |
| 个人 MCP | 事件来源和 Work 的 Watch 动态的后台检查从每分钟放宽到每 15 分钟 | 工具调用、订阅、回调投递与重试、备份 |

手动延后 24 小时后自动结束。“恢复”同时暂停该服务的自动延后，直到下一个 00:00 UTC；确认框显示本地时间，要用通行密钥确认。
自动策略只在「用量」页选 Workers Free 口径时生效：配额达到 80% 时延后非关键工作，降到 70% 以下时解除；
按 Workers Paid 口径只提醒，不自动延后。
每个服务的手动设置独立保存。其他应用没有此能力，不显示操作按钮。

## 资源登记

应用资源以各应用的 `wrangler.toml` 为准，账户和已核验资源身份在 [resources.toml](../config/resources.toml)。
应用 binding 之外的 R2 桶在 [account-resources.toml](../config/account-resources.toml) 明确登记归属：
`infra-state` 属于基础设施 bootstrap；仓库外的已有桶标为 `external`，不会自动接管。
Infra apply 先于应用绑定建的桶也在这里登记，直到绑定它的发布删掉这一项（生成器拒绝重复登记）。
D1 库的 id 要等创建后才有，创建前以 `[[d1]]` 按名字登记；记下 id 并绑定它的改动删掉这一项。

当前 Worker 列表来自 Cloudflare REST 实际清单，包含没有流量的 Worker。
Analytics 仍可能返回已经退休的 Worker，它们进入历史用量，不再计为当前未登记资源。
Analytics 缺少名称维度的汇总也不会被当作一个真实 Worker。
真实存在且没有登记的对象仍会报告异常，不能通过隐藏行消除。

新增或迁移资源后，在仓库根目录使用 Python 3.11 以上运行：

```sh
python3 tools/service-catalog/catalog.py
python3 tools/service-catalog/inventory.py --generate
python3 tools/service-catalog/catalog.py --check
python3 tools/service-catalog/inventory.py --check
```

提交生成的 `dashboard/worker/src/account-inventory.json` 与对应配置变更。
新增或改名资源时，同步 `dashboard/worker/src/registry.ts` 中的资源名称和归属；
Home 的测试会逐项核对清单，遗漏会阻止 CI 通过。
生成器拒绝未知归属、非法桶名和重复登记；CI 拒绝过期的生成清单。

## 检查实际账户

每天、每次 Private lane 运行结算（settled）或推迟（deferred）之后、Private lane 不跟随的每次成功 main CI 运行
（派发）之后以及手动运行 **Personal cloud reconcile** 时，
“Verify complete account resource registration”检查 Worker、D1、DO namespace 和 R2 的实际身份。
期望对象缺失或出现未登记对象都会失败；无法确认分页已经结束也会失败。
唯一例外是首次部署前的应用（`inventory.py` 的 `FIRST_DEPLOY_PENDING`）：它的 Worker 和绑定的桶可以暂缺，
DO namespace 还没有 id，既不期望也不报告；首次部署后的提交登记 id 并移除该项。
公开 Actions 日志只显示差异计数，不输出 provider 原始响应。

每天的定时运行，以及每次 Private lane 运行结算（settled）或推迟（deferred）之后的那次运行，还核对私有应用实际
运行的源码：它等于固定的 gitlink；gitlink 只因不需要发布的改动（例如文档）前进时，等于最新一次已验证的私有发布。
其余规则与失败代码（`PRIVATE_REVISION_*`）见 [CI/CD](ci-cd.md#reconciliation-follows-the-lane)。
日志只给固定代码，不显示地址或响应内容。

立即检查：

```sh
gh workflow run personal-cloud-reconcile.yml --ref main -f operation=check
```

确认差异归属后，补配置或走 [偏差修复流程](rebuild.md#检查与修复)。
数据库、桶和 namespace 缺失时先按恢复流程处理，不能创建空资源来让检查通过。
清单检查只读，不会采用或删除陌生对象。

CI 能阻止漏提交资源登记；账户内的手动改动要到下一次检查才能发现。
状态来源不可达或观测过旧时，Dashboard 保留“不确定”的提示并显示检查时间，不能用上一次成功代替当前核验。

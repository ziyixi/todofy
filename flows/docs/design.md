# 「自动化」（flows）设计

第一版的施工计划。做到哪里、下一步是什么，写在本分支的 handoff 文件里；做完后把本文改成对现状的说明。

## 一、owner 12-22 的决定

- 自己做，不用 n8n（不是我们的源码，难管）。界面要像现有的 D3 页面那样好；节点有统一接口；大部分是配置，允许少量代码；
  兼容 n8n 不是重点。
- 一个应用每天的主要工作保留它的直接接口；应用之间的**小联动**放进这里，不放进助理（Dot、Duet），也不放进定时任务。
- 第一版只有两条流程：**A 论文/PDF 进书架**，**B 网页变了帮我看一看**。B 搬过来以后，网页监视（Watch）里写死的
  「变化变任务」代码要删掉，让各应用是更干净的微服务。
- 明确不做：邮件变任务、转发邮件里的 PDF、早报的提醒、助理的任务。周日小结以后再说。
- 链接从助理进来：助理只有三个固定工具，先读一个清单，看有哪些流程能用；流程可以随时增减，工具不变。
- 样稿和设计页已发给 owner，说明了不等点头就做第一版；owner 有意见随时改。
- 通用规则：不做深色；不给 owner 批准或拒绝的按钮；不做「需要关注」清单；Tasks 的界面不动；proto 先行；迁移完删旧代码；
  新服务第一次发布就带备份、第二副本、恢复演练、监控、登记。没有 owner 点头不建新的程序钥匙。

## 三、流程文件

`flows/definitions/*.yaml`，一条流程一个文件，git 里的就是真相；网页把它画出来，也显示原文，第一版不能在网页上改。
构建时 `tools/flows/compile_flows.py`（pyyaml，SafeLoader，拒绝重复键，不解析日期）编成一个 `definitions.json`
（`[{id, text, parsed}]`），打进 Worker，做法照程序入口的目录生成。一个纯 TS 函数对着节点目录校验，
单元测试跑它，所以写错的流程过不了 CI。

`${…}` 取值：整个值只有一个标记时得到原值，否则拼成文字。只有 `==`、`!=`、`<`、`>`，用 `&&` 或 `||` 连接，和
`| parent`、`| link <app>` 两个管道。没有 JS。分支外的步骤不能引用分支里的步骤。最后一步是 `record` 的运行算「安静」。

```yaml
flow: paper
title: 论文/PDF 进书架
start:
  assistant: 用户给了一篇论文、一个 PDF 的链接，想以后读     # 何时用；没有这一行，助理就看不到
inputs:
  link: { title: 链接, kind: link }
limits: { runs_per_day: 30, model_usd_per_month: 0.5 }
about: ['${steps.ready.title}', '${inputs.link}']               # 运行的标题，取第一个有值的
steps:
  - { id: add, title: 放上书架, call: books.CreateBook, with: { source_uri: '${inputs.link}' } }
  - id: known
    title: 以前放过吗
    switch:
      - when: ${steps.add.create_time < run.start && steps.add.state != "uploading"}
        label: 已经有了
        steps: [{ id: had, title: 记一笔, record: 已经在书架上 }]
      - label: 新书
        steps:
          - { id: ready, title: 等它转好, wait: books.GetBook, with: { name: '${steps.add.name}' },
              until: '${answer.state == "ready" || answer.state == "failed"}', every: 1m, at_most: 1d }
          - id: worked
            title: 转好了吗
            switch:
              - when: ${steps.ready.state == "ready"}
                label: 转好了
                steps:
                  - { id: text, title: 取开头几段, call: books.ListPassages, with: { parent: '${steps.ready.name}' } }
                  - { id: summary, title: 写三句话, ask: paper-summary, with: { title: '${steps.ready.title}', text: '${steps.text.passages}' } }
                  - { id: task, title: 建阅读任务, call: tasks.CreateInboxTask, with: { title: '读 ${steps.ready.title}', description: '${steps.summary.text}', link: '${steps.ready.name | link books}' } }
              - label: 没转成
                steps:
                  - { id: failed, title: 告诉我, call: tasks.CreateInboxTask, with: { title: '读 ${inputs.link}（没能放上书架）', link: '${inputs.link}' } }
```

- B `page_changed.yaml`：`start.list: watch.ListChanges`，`every: 5m`，`subject: ${item.name}`，`from: <T>`
  （切换时刻，见第八节），`skip: ${item.shadow == true}`。步骤：`watch.GetWatch(name=${item.name | parent})` → 分支：`notify_policy == "none"`
  记一笔；没有 `intent`（这个页面关心什么）或上下文被截断，直接建任务，不问模型；其余 `ask: worth-a-look`
  （关心什么、页面名、前后文字），问不到时当作「说不准」→ 值得或说不准建任务，不值得就 `record` 写下理由。
  任务里只有网页的名字和 Watch 链接：变化摘要和模型的理由留在运行页，校验不让它们进任务（`watch/AGENTS.md` 的同一条规则）；
  名字里带着被监视的网址时改写成「监视 <id>」。
- 第三个小文件 `page_broken.yaml`「网页监视坏了」：Watch 的旧代码还负责告诉 owner「检查失效」「已自动暂停」，要一起搬：
  列 `watch.ListWatches`，状态坏了或因坏太久暂停的，设为「不提醒」的跳过，subject 是 `<watch 名>@<健康失败开始时间>`，直接建任务，
  不用模型。
- 自己启动的流程必须写 `start.from`（从哪个时刻起归它管），或者写 `trial: true`（试运行），两样都没有就过不了校验。
  `from` 比的是事情发生的时间：变化看确认时间，故障看第一次失败的时间。试运行照常列出、问模型、留下记录，但会改动别的应用的
  步骤不真的去做，运行以「没打扰你」结束，本来要发什么可以在那一步里看到。

## 四、节点与安全边界

节点就是目录里允许的 proto 方法，经账户内的 service binding 调用，不走公网。第一版目录写死八个：`books.CreateBook`、
`books.GetBook`、`books.ListPassages`、`watch.ListChanges`、`watch.ListWatches`、`watch.GetWatch`、`watch.GetChange`、
`tasks.CreateInboxTask`；再加 `ask`、`wait`、`switch`、`record`。效果取自 `common.effect.v1`；删除、发送、运维和
`EFFECT_PAGE_ONLY` 的方法永远不当节点；`EFFECT_SPEND` 节点（如 `books.CreateBook`）只允许在 owner 或助理主动触发的流程
（`start.assistant`）中声明 `spendAllowed: true` 使用，永远不允许定时轮询触发的流程（`start.list`）调用。目录里的字段名是给流程文件用的短名，映射到请求路径（`source_uri` → `book.source_uri`）。

- 网页、PDF、模型写的文字从不决定地址、去向和分支：条件只看枚举、布尔、数字、时间和资源名。模型的判断是一个枚举。
- 任务里的外来文字做成不带链接的纯文字（照 `tasks/worker/src/mail.ts` 的 `inertMarkdown`），限长，注明是模型写的。
- 链接只能是公开地址（`@ziyixi/worker-kit/public-url`，书架自己也查一遍）；看到邮件或网页里的链接不能启动流程。
- 日志只写 id、状态、计数和错误码，不写链接、标题和正文。

## 五、引擎

一个 Durable Object `FlowsState`（`flows-v1`，绑定 `FLOWS`），SQLite 存 flows（暂停、上次列表时间）、runs、run_steps，
一个闹钟：清理 → 到点的列表 → 到点的运行（并行但有上限）→ 备份一步 → 定下次。照 `books/worker/src/{state,chores,store}.ts`
和 `packages/worker-kit`、`backup-kit`、`worker-jobs` 写。

- **触发**：不加事件合同，Watch 不改。每 5 分钟列一次，没见过的名字开一次运行，唯一键是（流程，subject）。
  `ListChanges` 用 `parent: watches/-`、`filter: state = NEW`；它的 `start_time` 比的是**发现**时间，不是确认时间，所以每次要往回多看
  一段（至少两天），再按「是否见过」和确认时间 ≥ T 过滤，不能只从上次的时刻往后列。一次最多翻 10 页、500 条还没看过的变化。
  比 400 天更早的变化和故障不再开始运行，因为那时的运行记录已经清掉，「是否见过」答不出来。
- **两种调用**：书架和 Watch 用绑定的 `fetch`（`proto/ts/http-client.ts`，照 `api/worker/src/call.ts`）；Tasks 是 WorkerEntrypoint
  的 `TASKS.createInboxTask`（`proto/tasks/inbox/v1/task_inbox.proto`），错误码 `invalid_input`、`daily_limit`、`unavailable`。
  它没有链接字段：流程文件里的 `link` 由节点写成描述里的一行链接，只允许本账户应用的地址或运行输入的那个链接。
- **不重复**：请求 ID 由运行 id 加步骤算出（UUIDv5），步骤输入先冻结进库再发送。`CreateInboxTask` 按请求 ID 去重，`CreateBook`
  不带书的 ID，由书架按网址认书：同一个链接隔多久再发，都是同一本书，也不再建任务；上次没取到的那本会重新去取，按新书走完。
  恢复备份之后，变化从恢复时刻起算，免得再报一遍；故障照常报，因为恢复前刚开始的故障可能还没报过，宁可重复一次也不漏。
- **先等备份**：空库在恢复完成以前不接活也不列表；存储服务还没连上 Dropbox 时也等，最多一周。先写进去一行，备份就回不来了。
- **重试**：每步 15 秒起翻倍，最长 1 小时一次，直到 `at_most`（不写是 6 小时，最多一天；两条监视流程写一天）；对方明确拒绝（4xx）就结束为失败，可在页面上重试。
  每次绑定调用都套 `limited(...)`（等 todofy#1132 合并，它也管住读回答正文的时间）。
- **模型**：`ai-kit` 的 `ask(env.MODEL_ROUTER, feature, …)`，两个提示词 `flows/worker/ai/{paper-summary,worth-a-look}.prompt`，
  默认模型 `claude-haiku-5-5`（`effort: low`），白名单同时允许 `openai/gpt-6-luna`。B 在模型 10 分钟内问不到、或额度用完时，照旧直接建任务。
- **钱**：`model-router/settings/budget.json` 加 `"flows": {"cap_usd": 1, "inflight": 2, "per_call_usd": 0.02}`；2027 年 1 月
  只剩 0.02 美元空位，要把那个月 newsletter 的 10 降到 8.9（它已改用 Codex 订阅）。还要改
  `model-router/worker/src/{index,catalog,ops-catalog}.ts`、`packages/model-router-client/src/caller-models.json`，
  跑 `//model-router:check`（含 Lean 证明）。
- 同样的输入在运行中、或十分钟内刚跑过，再启动就回答同一次运行。Tasks 每个来源每天最多 20 条，超了第二天再建。

## 六、助理、手机、程序

- 工具（`flows/assistant/tools.toml`）：`flow_list`（ListStarters，读）、`flow_start`（StartRun：流程名加一个开放对象，由服务器
  检查，缺什么在错误里说清楚；马上回答运行 id）、`flow_run`（GetRun）。描述 ≤100 token，schema ≤200，`untrusted = true`。
  `guide.md` ≤400 token，另加一行「何时用」。Skill 只加一行。
- `StartRun` 与 `RetryRun` 的效果标成它能启动的节点里最重的一种（当前为 `EFFECT_SPEND`，因为 `paper` 流程调用 `books.CreateBook`）。
- 手机：iPhone 快捷指令打开 `https://<flows 的地址>/new#u=<编码后的链接>`，页面填好链接，点一下「开始」，不用钥匙。

## 七、网页

照 `money/web` 的骨架（React、react-query、`ui-charts/react`），样子以样稿为准：总览 `/`、流程 `/flows/<id>`（由文件画出的图加
原文）、一次运行 `/runs/<id>`（每步做了什么、多久、花多少、为什么没建任务）、`/new`。第一版不能在画布上改。样稿里没有的
东西不要加。每页都写进 `ui_check.json`。

## 八、切换 B（第 3 步），不丢也不重

第一版先上线 `flows` 应用与三条流程，暂不删除 Watch 现有的任务通知代码（`watch/worker/src/{tasks,notify}.ts`）。

1. **试运行（已完成）**：`page_changed` 和 `page_broken` 先写着 `trial: true`，任务只由 Watch 的旧代码建，所以一个变化不会变成两条任务。
   线上一次真实变化和一次页面故障各在运行页上走完、结论也对，才进入下一步。
2. **定时刻 T（现在，T = 2026-12-24T07:00:00Z）**：同一个 PR 里把两边写死，并在 T 之前发布。流程 B 用 `start.from: T` 换掉 `trial`，
   Watch 的旧代码只收 T 以前的（`watch/worker/src/limits.ts` 的 `TOLD_BY_FLOWS_FROM`）。T 以后的变化照样在 Watch 的变化列表里，
   故障照样进助理读的事件，只是 Watch 不再建任务，也不再进每日「网页变化」汇总。
   两边比同一个时间：变化是确认时间（`resolve_time`），故障是第一次失败的时间（`failure_start`），不是 Watch 发汇总的时间（每天
   14:00 UTC 以后，T 以前的变化可能在 T 以后才发出）。试运行留下、还没走完的运行属于 T 以前，引擎不会替它建任务。
3. **删旧代码**：跑过真实变化，而且 T 以前开始的故障都已恢复或自动暂停、旧汇总已发完，下一个 PR 再删掉
   `watch/worker/src/tasks.ts`、`notify.ts` 里通往 Tasks 的部分、绑定、信号、文档，并改 Home 的
   `dashboard/worker/src/registry-flows.ts`（系统图上 Watch → Tasks 的线）。

切换后和旧通知有意不同的地方：

- 写了关注点的变化先由模型判断，不值得看就不建任务，理由留在运行页。
- 「紧急」和「每日摘要」不再区分：一个变化一条任务，也没有「一天里第三次起等汇总」。Tasks 对一个来源每天最多收 20 条。
- 5 分钟内 owner 已经在 Watch 里点过「看过了」的变化不再建任务。
- 同一次故障只提醒一次，14 天后的自动暂停不再另建任务。
- 影子模式（试看规则会丢掉什么）留下的变化只在 Watch 里看，不建任务。

## 九、验收

- A：贴一个公开论文链接，几分钟后书架上有书，收件箱多一条带三句话和书架链接的任务；同一个链接再贴一次，不多书也不多任务。
- B：真实变化出现后，5 分钟内有一次运行；要么一条任务，要么页面上查得到「没打扰你」的理由。
- 关掉模型（测试里），B 仍建任务。备份、第二副本、恢复演练三项在 Home 上是绿的。
- 第一次发布会先失败，直到 Infra auto apply 建好存储桶和登录；之后再发一个小 PR 记下登录应用的 id、audience 和存储命名空间。

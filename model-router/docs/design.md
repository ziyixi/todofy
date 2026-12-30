# 统一调用

Mailsort、Todofy、书架、自动化和两个私有调用方通过同账户 service binding 调用 Router；Newsletter 使用一个外部调用口令，
只能调用 Codex 与 Claude 文本模型，其他供应商和向量在登记请求前返回 `MODEL_NOT_ALLOWED`。程序入口（`api`）经 `ModelsApi`
以 owner 控制台的身份调用，用的也是控制台的额度。
Router 选择供应商、调用模型、归一用量，把结果一次返回。应用继续负责提示词、预算、业务重试和工作流。
模型 key 只在 Router；VPS 保留原 Codex 订阅登录。

## 最小接口

普通生成只需要两个字段：

```json
{"model":"gpt-6.1-sol","input":"Summarize this synthetic example."}
```

目前业务需要的可选项只有 `instructions`（含稳定块缓存提示）、`effort`、`max_output_tokens`、
`output_schema_json`、`allow_fallback`、`timeout_ms`、`pictures`（见下文）、`feature`（用途，见“记录、图表和费用”）和
`thinking_off`（只有 Claude Haiku 接受，它的推理强度都在 high 及以下，可关闭思考；其他模型以 `PARAMETER_UNSUPPORTED` 拒绝）。Newsletter 的后续 turn 传 `conversation + input`。
没有 temperature、metadata、客户端 request ID、通用消息历史或参数回显。
现有推荐的数组根 Schema 由 Router 内部包装为模型需要的对象，返回前解包并按原 Schema 校验。`pattern` 和
`patternProperties` 的键在调用前就按回答校验器的 Unicode（`u`）规则编译，编译失败以 `INVALID_SCHEMA` 拒绝并指出位置，
不等模型运行后再报 `MODEL_INVALID_ANSWER`。回答不合 Schema 时，`MODEL_INVALID_ANSWER` 的 message 列出最多五处最内层违规
（实例位置和校验器给出的限制，不含回答内容），调用方可在纠错轮原样转给模型；完整 JSON 之后只多出 `}`/`]` 的回答按前面的完整值接受。
每次普通调用都是一次新调用；
Router 生成日志 ID，不维护客户端请求去重账本。结果返回 `name`、实际选用的 `model`、`output`、`usage`、
必要的 `error`，以及业务需要的 web observations 和 native fallback writers。

`Embed` 只接收实际模型和一组输入文本，返回有序向量、用量和错误。目录里的模型使用实际模型名，
每个条目注明 provider。Codex 订阅的是 `gpt-6.2-sol`（Newsletter 使用）与 `gpt-6.1-sol`，直接 OpenAI API 使用 `openai/gpt-6.1-sol` 等带前缀的 ID，避免同名模型走错连接。API 请求发给 Responses 的仍是原生模型名。
Todofy 自己维护邮件与日报的 Gemini fallback 顺序。

应用接口在 `proto/modelrouter/inference/v1/inference.proto`；owner 查询在同包 `console.proto`。
后者负责调用来源、时间、状态、正文保留期和统计。它们不进入普通推理响应。
所有调用方都在 monorepo 内，同次发布可以直接删除不用的字段，不保留空壳和 reserved 字段。

## OpenAI API

Router 复用现有 HTTP、截止时间、Schema 和用量处理，直接调用非流式 Responses API，使用 `store: false`。
当前目录提供 Astra、Sol 6.2、Sol 6.1、Terra 6.1 和 Luna；它们与 Codex 各自有独立的 Router ID、连接状态和统计。
私有推理绑定可使用 Luna、Terra 6.1、Sol 6.1、Sol 6.2 与 Claude Haiku 5.5，并读取目录公布的预留费率。
第二个私有调用方 `private-jobs` 服务无人值守的批处理作业：可用 OpenAI Luna/Terra 或 Claude Haiku 5.5 生成、用 BGE-M3 向量，同样走无状态路由、
不存正文。它的额度与其他调用方一样写在 `budget.json`（见下节“模型预算”），另有一道让路线：全账户本期的 Anthropic 记录
估价到 `yield_anthropic_usd`，它的 Claude 调用即让路（`CALLER_YIELDED`，`RESOURCE_EXHAUSTED`，到下一期才恢复），低于供应商停止线，
把余量留给其他应用。
两个私有调用方都可以把 Claude 或 OpenAI API 生成攒成私有批处理（见下文），按半价记账。
API 的实际响应模型记在 `reported_model`，请求索引保留目录 ID，按模型筛选不会因供应商版本名变化而丢失记录。
历史 Codex 记录只在读取时纠正 provider 显示，原记录及正文不改写。

Todofy 和 Mailsort 在各自设置页读取 Router 的目录，保存模型和推理强度，后续调用立即使用保存值。
未配置的选项不可新选；当前选择暂不可用时仍显示出来并说明原因。新增 provider 不切换既有默认值。
每个调用方只能用自己名单里的模型（`packages/model-router-client/src/caller-models.json`，`catalog.ts` 读它），目录也只列
这些：Mailsort 与 Todofy 是除 GPT-6 Astra 与 Codex 的 Sol 6.2 之外的文本模型，书架是 OpenAI API 的三个和 Claude 的 Haiku 与 Sonnet，
自动化是 Claude Haiku 5.5 与 `openai/gpt-6-luna`，Newsletter 机器凭据是 Codex 与 Claude 文本模型，私有调用方是各自的表；新加的路由要写进
名单才对它们可用。除 owner 控制台外，调用方不能要 `xhigh`/`max` 推理强度（目录里也不列），显式的 `max_output_tokens`
不能超过 32000；违反时答 `PERMISSION_DENIED`（`MODEL_NOT_ALLOWED`），什么都不登记。
Newsletter 的短会话可用 Codex 或 Claude（见下节）；其他 provider 没有会话实现。

一次独立生成可以带图片（`GenerateRequest.pictures`，`worker/src/pictures.ts`）：至多四张、base64 合计 2 MiB，只收 JPEG、PNG、WebP，
只发给 Claude 和 OpenAI API 的模型，会话和批次里都不收。Claude 先看图片再读文字，每张至多折合 4,784 个输入 token；OpenAI 的图片
固定用 `detail: high`，每张至多折合 3,000 个。预留额度按这两个数算。
请求记录只留图片的类型，不留文件。

OpenAI API 共享一枚 Router secret。

### 模型预算

控制台的只读 `GetUsage` 返回 `cycle_start_time`、`cycle_end_time`、`provider_budgets`、`caller_budgets` 和本期总额 `total_cap_microusd`。Router
按同一时刻取预算周期与生效额度（总额也在运行时读，改 `budget.json` 后页面随之变），复用准入时的本期读数，包含已登记的批次
预留和控制对象内记录的未结算金额。跨隔离实例尚未写回的用量可能稍后才可见。额度单位为微美元。读取失败的项页面写
“没读到”，已知零值显示为零。调用方跨供应商汇总，计入本期起点至下一期起点之前的用量。起止时刻分别用两个时间戳表示。请求里的
来源和模型筛选只作用于用量桶。用量桶默认按 UTC 日；`time_zone` 写明 IANA 时区时按那里的一天切（`local-days.ts`，夏令时换钟的那天可能分成两个桶），供请求页与
列表里的时间对齐。`ListRequests` 的 `state=unsuccessful` 一次列出失败、已取消和已中断。

owner 的模型预算是每期一个总额，唯一的声明在 `settings/budget.json`，改额度或改周期只改这一处。它是数据，不编进 Worker：合入
main 后 Settings 工作流把它写进 D1 的 `settings` 表。迁移 0011 只转换 0010 尚未发布的种子及其已接收副本，保留种子的 UTC 起止和额度。已发布配置不变。`settings.ts` 每 30 秒至多读一次，不需要发布：

- `cycle`：总额 `total_usd`，和一期从每月哪天几点开始：`day`（1 到 28）、`time`、`utc_offset`。现在是每月 23 日 16:00
  （UTC−08:00），Claude API 的赠送额度那时重新变成 100 美元（owner 2026-12-25）。时差写死，不跟夏令时走：一期总从 UTC 24 日
  0 点开始，加州夏天的钟面上是 17:00；这样一期正好由整的 UTC 日组成，和用量页的日图对得上。开始时刻必须是 UTC 的整点，因为私有
  调用方的用量、和 D1 没能记下的花费，都按 UTC 小时合并。花费永远是从本期开始起已记录调用的合计，没有计数器要清零：改了
  开始时间，就从记录重新算，已经花的不会丢，也不会多出一份额度。

- `providers`：每家供应商的停止线，金额只看这个文件（改金额不改文档）。本期该供应商已记录的估价到线即停接新调用，
  答 `MODEL_SPEND_LIMIT`。三家各算各的，各有一个部分索引（迁移 0005、0006、0008）。
- `callers`：Router 接受的每个调用方（owner 控制台、Mailsort、Todofy、书架、自动化、Newsletter 和两个私有调用方）各有上限
  `cap_usd`、在途上限 `inflight` 和单次调用的估价上界 `per_call_usd`。调用方本期在三家的记录估价合计到上限即停
  （`CALLER_SPEND_LIMIT`，`RESOURCE_EXHAUSTED`，到下一期恢复）；普通调用在它已有 `inflight` 个调用运行时等待
  （`CALLER_INFLIGHT_LIMIT`，`RESOURCE_EXHAUSTED`，`retry-after` 30 秒）。私有批处理按预留计入估价（见下文），
  不占在途名额，但预留加已记录估价必须放得进上限。
- `cycles`：某一期自己的总额、供应商停止线和调用方的上限与让路线，用那一期开始的日期命名（`2026-12-23`），只在那一期
  生效，其他期照常用上面的基础额度（`budget.ts` 的 `callerBudget`、`providerStop` 按调用时刻取）。owner 临时给一期加额度
  只写这里，过后自动回到基础额度，不用再提交一次；写了没有哪一期从那天开始的日期，读取时就拒绝。

规则与它的保证在 Lean 合同 [model-budget-v1](../../contracts/model-budget-v1/README.md)：按此规则准入，任何调用次序下
调用方每期的估价都不超过 `cap + inflight × per_call`。`budget.test.ts` 用合同导出的用例检查 `budget.ts` 的 `admit`。
改数值只需要 `//model-router:settings_check`：`budget_gate_test` 由 Lean 证明各调用方的上界之和不超过 `total_usd`，`cycles`
里每一期按它自己的额度各证一次；`settings.test.ts` 用 Worker 自己的读取函数读这个文件，并核对它恰好列出 Router 接受的
调用方。写入 D1 前 `tools/push-settings.ts` 再用同一个读取函数检查一次；Worker 读到坏的一行时沿用上一份好的；上一份
也存在同一张表里（`budget:accepted`），新起的 isolate 读得到，从没有过一份好的才拒绝调用（`MODEL_STORAGE_UNAVAILABLE`）。任何一期的总额都不能超过代码里的 `TOTAL_CEILING_USD`（150 美元）。

在途数：经 DO 的调用方数 D1 里未超时的 running 记录，私有调用方数本 isolate 内的调用（多个 isolate 可能各自放行，是合同
README 写明的前提）。经 DO 的准入与登记对同一调用方串行，不会两次都按同一个数放行；私有路由不排队，每次调用只数同一
isolate 里在它之前开始的，结果一样。

私有调用的调用方中途断开时，运行时最多再给这次请求 30 秒（`waitUntil`）：供应商在 20 秒内答复就按实际用量记账；否则中止
调用，按该次请求的预留额度补记一条 `cancelled` 记录，用量保持未提供、错误信息写明费用是估算，名额同时归还。还没发给供应商
就断开的不再发出。连补记都来不及的，截止时间过后一分钟，由同一 isolate 的下一次私有请求按预留额度补记。每次调用只记一次，
补记的估算计入本期估价，但不算 `per_call_usd` 的前提被打破。断开信号（`request.signal`）自兼容日期 2026-11-17 起默认开启。批次
提交途中调用方断开的，它拿不到批次名，Router 就让供应商取消这一批，请求记录按预留额度留作估算（`interrupted`）。经 DO 的
调用在调用方断开后照常跑完。

供应商没报用量（或没有价格）的调用按该次请求的预留额度计入供应商和调用方的估价（参数错误、授权和限额拒绝这类没开始
计费的除外）。私有调用超时、或供应商答复了却没报用量时，这笔预留额度作为估算写进 D1，isolate 回收后仍算在本期；供应商不可用
这类失败多半没有计费，只在本 isolate 的内存里计入。读不到本期账本时拒绝新请求（`UNAVAILABLE`，
`MODEL_STORAGE_UNAVAILABLE`），私有路由的新 isolate 也不按零放行。私有路由的 isolate 每 5 分钟从 D1 重读估价，别的 isolate
已结算的批次随之按实际费用计；它攒在内存里的用量约 10 秒内写回 D1，不等下一次调用。估价不等于账单：在途调用仍可能产生差额，
Console 的月度花费上限仍是账单硬上限，它仍在每月 1 日重置，不跟这里的周期。

D1 或正文桶 15 秒没有回答，就当这次没读到、没存上（`worker/src/dependencies.ts`）：已经付费的答复照样交给调用方，后面的
调用不再等它。不等的那次写入也可能还是存上了：这笔费用（私有调用方一小时一条的合计连同次数）在本期会多算一次，不会少算；
没登记成的请求可能留下一条 running 记录，最多 20 分钟内占着一个在途名额。

合同证明的上界依赖两条 Router 自己能核对的前提，在结算时检查（`budget.ts` 的 `callOverBound` 与 `premiseReport`）：
普通调用（经 DO 或私有无状态路由）结算后的估价超过调用方的 `per_call_usd`，或私有批处理结算后的估价超过它请求记录里
一直占着的预留，就在 D1 `budget_breaches`（迁移 0009，每期每个调用方每种一行，按请求元数据的期限清理）记一笔。
Ops 状态报计数 `budget_calls_over_bound_cycle`、`budget_batches_over_reservation_cycle`，任一大于 0 时报信号
`budget_premise_broken`：调用的那条在本期最大估价仍高于当前 `per_call_usd` 时一直在（调高 budget.json 后预算检查
重新核对总和），批处理的那条在最后一批发出后保留 7 天。信号另按调用方各报一项 `call_<调用方>` 或 `batch_<调用方>`（连字符
换成下划线），值是最贵的一次超出百分之几：调用对当前的 `per_call_usd`，批处理对它自己的预留。`last_failure_ms` 是其中最近一次调用
或批处理发出的时间，不是结算的时间：上限和预留在发出时就定了，Home 用它分清修好之前发出的和之后又超的。它只是证据，
不拒绝任何调用；读失败时不报计数也不报警。
赠送 API credit 可用于 Responses，与 Codex 订阅额度独立；达到上述限制或耗尽 credit 返回
`MODEL_SPEND_LIMIT`，普通速率限制另行返回。不自动回退到另一个供应商。

## Newsletter 短会话

Newsletter 先登记一个随机 context name，再发送平铺的创建参数；创建与关闭只返回确认。一次最多 14 分钟（batch context 见下），
turn 不续期。同一个 context 顺序执行，仍能补问一次，并取得实际 search/open observations。没有查询会话、
供应商通用聊天历史或跨重启恢复。Router 的短期归属与截止时间放在现有 DO storage。

Codex context 的 SDK thread 留在 VPS。开启和关闭各至多等网关 120 秒，网关不回答或回答迟迟不完时返回可重试的 `UNAVAILABLE`。关闭会等待执行清理；失败时 Newsletter 继续保留自己已有的排空记录。
到期时网关按同一截止时间自行关闭 SDK context，Router 只删除自己的归属记录，不再调用 VPS。私有 SSE heartbeat
仅用于保持 Tunnel 请求存活，应用收到最终 JSON。

Claude context 只在 Router 里：每个成功 turn 之后，把发送过的消息和 Claude 原样返回的内容（含 thinking 与网页
工具结果）写进私有 R2 的 `conversations/<id>.json`，下一 turn 原样发回再追加，失败的 turn 不写入。关闭或到期时
删除该对象，桶的 7 天生命周期兜底。网页研究使用 Claude 的服务端 `web_search` 与 `web_fetch`（只直接调用，
不启用动态过滤），每个成功的 `web_fetch` 结果记为一次 open，成功的搜索结果记为 searched；`pause_turn`
在同一 turn 内续跑，连同第一次最多 8 次请求，用量逐次相加，搜索另按每千次 10 美元计入估价。多轮请求用自动 prompt
cache。若 API 不接受带 Schema 的约束输出（例如与网页引用冲突），首个 turn 改为在 system 里写明 Schema，
并在整个 context 保持，Router 仍按调用方的原 Schema 校验答案。Claude 不支持的 Schema 关键字（长度、数值
范围、`maxItems` 等）只从发给供应商的副本里去掉。

### Batch context

Claude context 可在创建时设 `batch`：每个请求改走 Message Batches（单请求的 batch），token 半价，请求体、网页工具、
Schema 处理和历史都与流式 turn 相同；搜索费不打折。生命周期最长 6 小时（`timeout_ms` 上限 21600000，0 即取它），
这也是其中每个 turn 的截止时间，远在供应商 24 小时过期之前。`Generate` 登记请求、提交 batch 后立即返回
`pending`（供应商拒绝提交时直接返回失败结果）；调用方用 `AwaitTurn` 轮询：仍在排队或运行返回 `pending`，
结束后返回与流式 turn 相同的 `Generation`，在下一 turn 或关闭前可重复读取（取自请求记录）。

每次 `AwaitTurn` 最多问一次供应商，同一 context 10 秒内的再次轮询直接答 `pending`；检查失败（超时、5xx、限流）
保留 turn 待下次检查。`pause_turn` 和首个 turn 约束输出被拒都在新的 batch 里续跑，规则同流式 turn。待处理的
turn 状态放在 DO storage（`batch-turn:<context>`）与私有 R2（`<context>.turn.json`），结束后删除。关闭 context
或到期（Alarm）时取消仍在运行的 batch，请求记为 `cancelled` 或 `MODEL_TIMEOUT`，保留已计费的用量。维护模式和
`pause_background_callers` 都放行 `AwaitTurn`（与关闭一样，只完成已开始的工作）。请求记录带 `batch`；
每日清理和 Ops 的 `model_execution_unknown` 对 batch context 的行用 7 小时阈值。

## 私有批处理

两个私有调用方可以把彼此独立的 Claude 或 OpenAI API 生成攒成一个供应商 batch（Anthropic Message Batches 或 OpenAI Batch API `/v1/files` + `/v1/batches`，token 半价），走同一条无状态
路由：不经 Durable Object，不存正文。`CreateBatch` 一次最多 100 条，每条是调用方自己的 `Generate` 请求加一个批内
唯一的 ID（1 到 64 个字母、数字、`_` 或 `-`），规则与私有单次调用相同（模型白名单、输出上限 128 到 16000、没有
context 和 fallback）；另外全批用同一个 Claude 或 OpenAI API 模型，条目不带自己的截止时间，输出 Schema 的根必须是 object。
Router 立即提交并答 `batches/{UUID}`（运行中）。调用方用 `GetBatch` 轮询，供应商结束后得到每条的结果（顺序随
供应商，按 ID 对应），在供应商保留结果的期限内可以重复读取。`CancelBatch` 请供应商停止，已经完成的条目保留
结果和费用。Router 不保留请求，所以读取时不按 Schema 校验输出，由调用方自己校验。未知的或别的调用方的批次答
`BATCH_NOT_FOUND`（NOT_FOUND），调用方应重新提交这些条目。

调用方可以在 `CreateBatch` 里带一个 `batch_id`（UUID，提交前先记在自己那边），批次就叫 `batches/{batch_id}`。
提交的回答丢了也不用再付一次钱：读这个名字，读到就照常等结果；提交的两分钟时限过后仍是 `BATCH_NOT_FOUND`，说明
没有这一批，可以重新提交。用同一个 ID 再提交一次，答的是已有的那一批；换了模型或条目数答 `BATCH_EXISTS`
（ALREADY_EXISTS）。没有带 ID 的调用方如果在提交途中离开，就再也拿不到名字，Router 会取消那一批；带了 ID 的不取消。
剩下两个空当里 Router 自己也不知道有这一批：供应商收下了、回答没传到 Router；或者 Router 收到回答、还没写进 D1
就被平台中断。这两处没有处理。

提交前，Router 按每条文本最多的 token 数（每两个 UTF-8 字节算一个，另加 500；Claude 现在的分词平均约 2.5 个字符
一个）和输出上限，以半价算出这一批的最高费用作为预留。预留加上本期
已记录的估价必须放得进对应供应商停止线（否则 `MODEL_SPEND_LIMIT`），也必须放得进调用方自己的上限与让路线；
同一 isolate 里先登记、还在提交的批次，预留也算进去。预留记在
批次的请求记录上（running），所以之后的调用都把它算进本期。供应商结束后的第一次读取把记录结算为实际用量：全部
成功为 succeeded，全部被取消为 cancelled，否则为 failed，错误里写明几条失败和第一条的原因；缓存的本期估价按差额
调整。有条目费用未知时保留预留值。D1 的 `batches` 表只把批次 UUID 对应到供应商的 batch ID、调用方和条目数，与
请求记录一样保留 90 天，不进备份。供应商最迟 24 小时结束一个 batch，所以每日清理和 Ops 的
`model_execution_unknown` 对私有批次用 25 小时阈值；被标为 interrupted 的批次在下一次读取时照样结算。其他调用方
调用批处理接口答 `METHOD_NOT_ALLOWED`，它们用 batch context。

## 错误原因

执行失败放在结果的 `error`；调用前的拒绝（鉴权、`MODEL_NOT_ALLOWED`、维护、无法登记）用 HTTP
google.rpc.Status，携带同样的原因名。完整清单和 code 在 `inference.proto` 的 `ModelError.reason` 注释里。
调用方按原因分四类处理：

- 配置（暂停，不消耗单条尝试）：`MODEL_AUTH`（含 Gemini 以 400 拒绝的 key）、`MODEL_NOT_CONFIGURED`
  （供应商 404、Gemini 400 `FAILED_PRECONDITION`、缺 key 或路由）、`MODEL_NOT_ALLOWED`、`MODEL_SPEND_LIMIT`。
- 内容相关（单条计数，小上限）：`MODEL_INVALID_REQUEST`（供应商 400/413/422）、`MODEL_INVALID_ANSWER`、
  `MODEL_REFUSED`、`MODEL_OUTPUT_LIMIT`、`MODEL_UNSUPPORTED_TOOL`。
- `MODEL_TIMEOUT` 表示超过期限，包括 Router 自己的截止时间；`MODEL_CANCELLED` 只表示调用方真的取消。
- 基础设施或容量（整轮延后，遵守 `retry_after_seconds`，不消耗尝试）：`MODEL_QUOTA`、`MODEL_RATE_LIMIT`、
  `MODEL_UNAVAILABLE`、`MODEL_BUSY`、`MODEL_MAINTENANCE`、`MODEL_STORAGE_UNAVAILABLE`、`MODEL_EXECUTOR_*`、
  `MODEL_INTERNAL`，以及抛出的传输错误。

未列出的原因按 code 归类：3 为内容相关，4 为超时，7、9、16 为配置，其余为基础设施。

## 记录、图表和费用

D1 保存内容之外的请求记录 90 天，私有 R2 保存输入/输出 7 天。owner 列表不带正文；点击详情才读 R2。
Mailsort 的请求含脱敏邮件，书架的含书页，自动化的含论文摘录或受监视网页的文字。和私有调用方一样，
这些调用只存元数据与用量。自动化用 `flows.paper-summary` 和 `flows.worth-a-look` 区分用途。
已过期的内容不因查看旧记录而恢复。旧记录及其原请求保持可读，目录和历史索引用真实模型身份。
部署或重置截断的调用会停在 running；每日清理把开始超过 20 分钟（batch turn 为 7 小时，私有批次为 25 小时）的这类记录标为
interrupted，不重新执行。在此之前 Ops 的 `model_execution_unknown` 在两天窗口内持续可见，带上个数、最早一个等了
多少分钟（`oldest_minutes`）和每家模型各几个（`provider_<名字>`）。
未报告的服务端模型身份继续显示未知，不把配置值冒充供应商回报。

用量由 `console-usage.ts` 从请求记录聚合。`GetUsage` 一天的范围按 UTC 小时、更长按 UTC 日分桶，每桶一个调用方和一个
模型：次数、成功与失败、token 和估价；另答每个调用方最近 7 个 UTC 日的次数、失败、成功文本调用的用时中位数和 95 分位。
`GetUsageDetail` 是点开一处图时的那一次读取：至多 31 天的范围，可限定一个调用方或模型，答最贵的 8 条请求（无正文）、
失败原因、按日（一天以内按小时）的用时、按用途的次数与费用，一天以内另答按小时的用量桶。
用途是调用方在 `GenerateRequest.feature` 里写的 `<应用>.<功能>`：模型看不到它，请求记录留着它，私有调用方一小时一条的合计
按它和失败的原因再分开，私有批次在各条写得一样时记下它。没写的算进空的一行。
次数是调用次数：私有调用方一小时一条的合计记录带 `call_count`，私有批次按条数算；早先没有记次数的合计行使那一桶带
`count_partial`，页面写“至少”。批量调用不参与用时统计。
API 估价与订阅的假设 API 价值分开显示。后者不会进入 Mailsort 的 API 消费账本。
费用按已知请求求小计，细节窗口另写没有估算的调用数；未知用量不按零计算。供应商在生成前以 4xx 拒绝的调用不计费，
按零用量、零费用记录；超时、停滞和中断的流保持未知（私有调用除外：超时的、答复里没有用量的和调用方已断开的，按预留额度记录并
标明是估算）。向量走平台配额，不报告 token，不影响 token 完整性。
订阅金额统一按 Standard 文本价折算，SDK 累计 token 不能确定每次内部调用的上下文档位。
金额不包含工具、存储、税费或服务档位附加费。OpenAI API 的 Standard 文本估价计入已知的长上下文
档位和缓存读写费用；缺少计价信息时保留用量并明确显示估价未知。
Claude 的 native fallback 按实际 writer 和缓存 TTL 逐段估价。

OpenAI 适配器固定请求 Standard，缓存沿用官方默认的 30 分钟。供应商返回的计价信息优先；
可选档位或缓存分项缺失时，用该次请求已确定的设置估价，单项缓存写入量可由总量减去另一项得到。
普通输入、缓存读取、缓存写入和输出分别计价，不重复加总缓存 token。
见[官方缓存计价](https://developers.openai.com/api/docs/guides/prompt-caching)。估价缺失不改变推理成功状态，
调用方也不能把它当作模型内容错误；预算仍在下一次调用前按各自已知账本检查。

费率集中在 `worker/src/providers/pricing.ts`，注明官方来源和核对日期。供应商写明生效日期的新价提前写进这份小表，
到日自动换用：Google Flash 3.8 的优惠价到 2026-12-31，2027-01-01（UTC）起按正式价，是原来的两倍。不增加自动计价服务。

### Anthropic estimate

Ops 计数 `anthropic_estimated_cycle_usd` 是 Router 自己对本期 Claude 调用的估价（与
Anthropic 停止线同一查询），只用于显示。真实账单要 Admin API，个人 Console 组织拿不到（2026-12-08
实测 404），owner 选择不转团队组织，所以不读账单；硬上限是 Console 的月度花费上限。

2026-12-08 对照 Console 费用页：token 估价与账单相符（Haiku 超 100k 的高价按每次迭代计，合计每天约 $0.1），
多出来的是网页搜索：长研究回合的 `server_tool_use.web_search_requests` 约为 Console 计费次数的 2 倍。API 只对返回
结果的搜索计费，所以每条响应按其自身内容里成功的 `web_search_tool_result` 块计数，与上报值取小（`claudeUsage` 的
`completedSearches`）。

### Ops signals

`MAINTENANCE_MODE=true` 时，Ops 返回 `health=down`、`modes.maintenance=true` 和
`maintenance_mode` 信号，同时保留请求、备份和预算状态。仅暂停后台调用方时，信息提示不影响健康状态。
D1 或 `RouterEngine` 读不到，或 8 秒内没答完时，Ops 返回 `health=down` 和 `status_unavailable`，不让 Home 等到超时。

Ops 计数另有 `openai_estimated_cycle_usd` 与 `gemini_estimated_cycle_usd`，与各自的停止线同一查询；`budget_cycle_days` 与
`budget_cycle_days_left` 是本期共几天、还剩几天，Home 由它们估期末的花费。信号（`ops.ts`）：
`anthropic_spend_80` 在 Anthropic 本期估算到其停止线（`budget.json`）80% 时出现；`api_spend_limit`
列出已到停止线的供应商；`caller_spend_limit` 列出本期记录估价已到 `budget.json` 上限的调用方：`count` 是几个，
每个另有一项 `caller_<调用方>`（连字符换成下划线），值是用掉了上限的百分之几，owner 自己在控制台的试运行不报
（页面上当场就说到了上限，没有应用因此停下）；`provider_auth_failed` 在某家 API 一天内、
上次成功之后连续 3 次 `MODEL_AUTH` 失败时出现，成功一次即消失；`machine_credential_short` 在 Newsletter 机器令牌
（含轮换期间的上一枚）短于 32 个字符时出现；`setting_refused` 在最新推上来的预算没被采用时出现，
Router 继续用上一份（没有上一份时所有调用都停，`health=down`），Home 再问一次 `listSettings`，把是哪个版本、为什么写进事项。

## 备份

每天 04:40 UTC 清理到期记录，04:47 UTC 备份。两个任务声明在 `app.toml` 的 `[[jobs]]`，由 `RouterEngine` 的 Alarm 执行
（`worker/src/upkeep.ts`），漏掉的一次会补上。备份的步骤、重试和清理是共用的 `@ziyixi/backup-kit`，不暂停推理：D1 里已结束的
记录及其仍保留的正文进入独立私有 `BACKUPS` 桶，manifest 最后写入；不复制密钥、SDK 状态或会话，不重放请求。代码只留最新 7 份
完整的每日备份，正文桶保留七天，因此备份中的正文最多可能存在约十四天；任务停了，代码不删副本，直到被新副本取代。
详见[备份与恢复](backup.md)。

Home 可经 Ops 入口的 ops.catalog.v1 调 `backup_now`（`worker/src/ops-catalog.ts`）：用同样的步骤立即做一份手动备份，
只保留最新一份，不占每日备份、不改每日计划，期间推理照常。运行账本在 `RouterEngine` 的 SQLite 里，不在 D1、不进备份。

owner 可以让助理经 Home 调 `pause_background_callers`（T2，Home 自己从不发起）：到 until（最长 24 小时，必须提供）前，非交互调用方
（应用绑定 mailsort、todofy、books、flows、Newsletter 机器凭据和两个私有调用方）的新推理答可重试的 `UNAVAILABLE`（原因
`MODEL_MAINTENANCE`，响应头带到期的 Retry-After）；owner 控制台、进行中的调用和关闭会话照常。各调用方按自己的方式重试
（[ops-v1 实现参考](../../contracts/ops-v1/IMPLEMENTATION.md#model-router)），24 小时的暂停不会让邮件放弃。
暂停状态在 `RouterEngine` 自己的存储里，不进 D1、不进备份。两个私有调用方的无状态路由每个 isolate 最多每分钟向引擎读一次
暂停状态（读不到时沿用上次的结果），等待和取消已有的批次照常。until 不晚于现在即提前结束。暂停期间 Ops 状态报告 `op_paused`。

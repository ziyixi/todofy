# Newsletter 控制台

每日简报的私人只读界面：今天、期刊、来源、模型和运行（运行记录与备份）。Newsletter 的 SQLite 是权威记录，思源笔记里的
是它的存档。控制台不能运行、发送、重试或修改任何业务。

```sh
bazel test //newsletter-console:check
bazel build //newsletter-console
```

Worker 验证 owner Access 后，经固定路径把有界 GET/HEAD 转发给 Newsletter 的只读监听。它没有存储绑定，回答
保持 pre-encoded，避免在普通 Worker 内重新解析大正文。前端按需读取期刊/邮件，并隔离展示不可信 HTML。

首屏（今天）回答“今天这一期怎么来的”：一行事实、六个步骤、最新一期、线索去向、这次运行的时间和最近 14 天的用时。
数字和图只来自 `GetOverview` 与 `SummarizeRecentDays` 两次读取。点任何一步、一个方向或一天，都打开同一个窗口，先图后文；窗口
写在地址里（`#/?open=<种类>-<id>`），可以直接打开，返回键关闭。等 owner 处理的事项只在 Tasks，这里不列。图来自
[图表库](../packages/ui-charts/README.md)，本应用只把读到的记录换成图的输入（`web/src/today.ts`、`windows.ts`、`archive.ts`，纯函数）。

其余各页都是“先看全部，点开再看一个”，点开的都是居中的一个窗口，选了什么写在地址里：

| 页 | 看全部 | 点开 | 纯函数 |
| --- | --- | --- | --- |
| 期刊 | 每天的内容排成卡片：图、标题、来源、日期和两行摘要，左边按栏目挑 | 这一条的全文、图和来源，可以上一条、下一条 | `feed.ts` |
| 运行记录 | 每天的运行用了多久，先选时间，再一行一次运行 | 这次运行的步骤；“运行详情”是单独一页，时间线下面一次看一类记录 | `runs.ts` |
| 模型 | 每天每个型号用了多少 tokens，花在哪一步，最慢的一次离时限多远 | 一步：每天用了多久，按用途用了多少 | `usage.ts` |
| 来源 | 每个方向每天进候选的条数，左边挑一个方向 | 一个订阅源最近几次送来多少、怎么样 | `sources.ts` |

- 期刊可按月跳转，切换栏目保留月份。读整期后返回，列表保留展开的天数和位置。点击来源编号后可从对应条目回到正文。
- 通用刊名「每日简报」在阅读和备份页用首篇标题区分，邮件原文保持不变。
- 卡片的图是那一条自己的图表（随期刊冻结，`EditionSection.chart`）；没有图表的由 `Art.tsx` 按栏目画一张，同一条每次都一样。
- 打开的列表每两分钟重读。数据时间取当前页面各读数中最早的一次。某处刷新失败时保留它上次的结果并提示时间。
- 运行图分开标示未写成、已写好未发出、投递结果未确认和已接收。排队或运行时，尚未开始的步骤不作失败处理。
- 运行和用量一次读完全部历史（`ListRuns`、`SummarizeModelUsage`），换时间只重画，不翻页；时间写在地址里（`times.ts`）。
  时间长时几天合成一根柱子，标题和说明跟着改成“每 7 天……”。
- 选时间的图、一行一条的记录和左边的窄名单都是图表库的共用件，不在这里另写。
- 打开时先显示浏览器里留着的上一次读数，再换成新的（[offline-shell](../packages/offline-shell/README.md#an-app-that-opens-at-once)）；
  只留列表和汇总，单期期刊、邮件和单次运行每次都重新读（`web/src/api.ts` 的 `KEPT`）。

备份页回答“都存进思源了吗”：最近存好的一期、一共多少期、有没有没存成的；一格一天的月历、每天新收的材料和最近几期，点一天看
那天的几期（`#/backup?open=<日期>`）。全部来自 `GetArchiveStatus` 一次读取，那是引擎自己记下的结果，读这一页不访问思源。

同一个 owner Access 应用覆盖控制台主机与平台的精确读取路径。转发只使用刚验证的 owner 断言；owner 身份复用
Home 的声明，不新增 service token，也不接收 Home 的其他 secret。

- [Newsletter 控制台合同与监听](../newsletter/docs/console.md)
- [根接口合同](../contracts/newsletter-ui-v1/README.md)、[协作规则](AGENTS.md)
- [CI/CD](../docs/ci-cd.md)、[资源/首次配置](../docs/rebuild.md)

测试使用合成回答、golden fixtures 和假签发者。正常发布先确保 Newsletter 监听与接口可用，再发布控制台；核对
匿名 Access 拦截、实际版本和同一 main SHA 的对账。

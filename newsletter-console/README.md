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

备份页回答“都存进思源了吗”：最近存好的一期、一共多少期、有没有没存成的；一格一天的月历、每天新收的材料和最近几期，点一天看
那天的几期（`#/backup?open=<日期>`）。全部来自 `GetArchiveStatus` 一次读取，那是引擎自己记下的结果，读这一页不访问思源。

同一个 owner Access 应用覆盖控制台主机与平台的精确读取路径。转发只使用刚验证的 owner 断言；owner 身份复用
Home 的声明，不新增 service token，也不接收 Home 的其他 secret。

- [Newsletter 控制台合同与监听](../newsletter/docs/console.md)
- [根接口合同](../contracts/newsletter-ui-v1/README.md)、[协作规则](AGENTS.md)
- [CI/CD](../docs/ci-cd.md)、[资源/首次配置](../docs/rebuild.md)

测试使用合成回答、golden fixtures 和假签发者。正常发布先确保 Newsletter 监听与接口可用，再发布控制台；核对
匿名 Access 拦截、实际版本和同一 main SHA 的对账。配置已登记后不重复执行旧首次上线清单。

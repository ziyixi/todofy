# Model Router

个人云的统一模型入口。应用使用根 `modelrouter.inference.v1`；供应商协议、连接、用量和估价集中在 Router。
私人控制台（界面名「模型路由」）提供用量概览、请求详情和试运行（Playground）。

```sh
bazel test //model-router:check
bazel build //model-router
```

- `worker/`：鉴权、统一 API、供应商适配和 `RouterEngine`。
- `web/`：用量、详情、试运行；图表来自 `packages/ui-charts`，共享的应用栏与切换器来自 `packages/ui-shell`，颜色来自
  `packages/ui-tokens`。
- `migrations/`：D1 请求元数据；输入/输出放私有 R2。
- `settings/budget.json`：模型预算和它每期从哪天几点开始，是数据，合入 main 后不经发布生效。
- VPS `codex-gateway/`：固定版本的官方 Codex SDK，保留既有订阅登录。

Todofy、Mailsort 在各自设置页选择模型，无需重新发布。Codex 与 OpenAI API 的同名模型分开：
`gpt-6.2-sol`、`gpt-6.1-sol` 使用订阅，`openai/gpt-6.2-sol`、`openai/gpt-6.1-sol` 使用 API。
模型目录和费率以代码为准，未报告的用量不按零计算。

概览是一屏统合图表：本期费用花在哪（按应用或按模型，条是用掉了自己上限的多少，竖线是照最近 7 天的速度到期末的位置）、
每天的费用（虚线是总额摊到每天），和每个应用的快慢与失败。点任何一处打开同一个细节窗口：应用、模型、某一天、快慢、预算或
模型目录，再点里面的内容就换成那一项；窗口的内容写在地址里（`#/overview/app/<调用方>`），刷新和返回都有效。日期按 UTC 日，
预算的一期由整的 UTC 日组成。应用与供应商两组金额有重叠，不要相加；订阅调用只计次数和参考价值，不算进费用。

请求页先看多少，再看每一次：上面是九十天的调用（按应用、模型或结果分），下面那条窄带上的窗口可以拖动来选时间，也可以按
24 小时、7 天、30 天、90 天，或点一根柱子只看那一天；一天以内按小时画。筛选选了就生效：应用和模型的筛选让数字、图、
失败原因、用途和列表一起变，结果的筛选只管图和列表。选了什么写在地址里（`#/requests?range=24h&app=<调用方>`），刷新和
链接都留得住。列表一行一条，按天分组，细条是这次用时与该应用最近 7 天 95% 的调用相比；点开在同一个细节窗口里看用时、
token、内容和用量（`#/requests/<编号>`）。这一页的一天是浏览器所在时区的一天，不是 UTC 日。

供应商 key 只在 Router secrets，不进 GitHub、客户端或 VPS。普通调用一次返回最终结果；应用保留自己的
提示词、预算和业务重试。修改 Router 不会重算邮件、重发 Newsletter 或解除应用暂停。

自动化、Mailsort、书架和私有调用方只保留元数据与用量。其他调用的输入与输出保留 7 天，元数据保留 90 天，代码保留最新 7 份完整的每日备份；Home 的 `backup_now` 可立即另存一份手动备份，
`pause_background_callers` 可在最长 24 小时内暂停非交互调用方的新推理（owner 控制台照常）。
详见[接口和数据](docs/design.md)、
[发布](docs/deployment.md)、[恢复](docs/backup.md)与[验收边界](docs/verification.md)。

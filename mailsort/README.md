# Mailsort

私人 Gmail 阅读队列，使用四个单层英文标签：

| 标签 | 含义 | Gmail 动作 |
| --- | --- | --- |
| P1 | 需要及时查看 | 留在 Inbox |
| P2 | 两三天内查看的重要信息/跟进 | 归档 |
| P3 | 值得周末查看的周期总结/内容 | 归档 |
| P4 | 留作参考的通知和促销 | 归档 |

不标已读、不发送、不删除邮件；星标和无关标签保持。没有自动提醒或任务创建。

```sh
bazel test //mailsort:check
bazel build //mailsort
```

## 使用

总览是「邮件」套件的首页：今天的信走到哪一步、谁判的、分到哪一级，加上一周里几点到信、28 天每天各级多少封和谁写得最多；点开看那一部分自己的图和信。

设置页可修改模型、思考强度、分类间隔和提示词，无需重新发布。模型目录来自 Router，明确区分 Codex 订阅和
OpenAI/Claude/Gemini API；凭据只在 Router。基础提示词有合成输入/JSON 输出例子，个人规则可覆盖偏好，代码
不按品牌/发件人分级；唯一的固定规则是账户安全发件人的已认证邮件从不归档（`worker/src/dmarc.ts`）。保存只影响
之后的批次，不重判已分类邮件。

自动分类默认每 15 分钟，范围限定最近 48 小时仍在 Inbox 且无 P1–P4 的邮件，已读也包括。每批最多十封，一次
模型请求；已接受的积压保留自己的重试/额度等待。手动整理未读不会因部署自行启动。

在「分级」点「整理当前未读」，先看 Gmail 给出的数量，再确认是否开始。范围包括归档邮件，排除垃圾邮件和回收站。
整理过程中可以点「停止整理」。当前这组完成后停止，已改过的标签保留，日常自动分级继续按原设置运行。

Off 不执行；Shadow 记录判断但不改 Gmail；Live 应用判断。部署上限可降低用户模式。失败不会伪造 P1，缺失费用
估算不会把成功结果变成失败或触发另一次付费请求。API 用量/估价主要在 Router；Claude 的既有本地记录消费限制
仍只在选择 Claude 时生效，历史不会因切换模型清零。

## 维护

一个 Worker/UI；SQLite DO 保存设置、提示词、待办与写入账本。`gmail.ts` 是唯一 Google 操作入口；应用只通过统一
Router 合同调用模型。Gmail 授权是 owner 从本机用 `deploy/mint-token.mjs` 写入的 Worker secret，发布不覆盖，不进入
GitHub。拿到钥匙的程序经[程序入口](../api/README.md)走同一套 API，页面能做的都能做。

空存储先查最新完整备份。恢复期间暂停收件和分拣，恢复后不重放 Gmail 写入。Home 可经 Ops 的 `backup_now` 另做一份手动备份（只留最新一份，
不占 30 份定时轮转，复制期间流水线暂停）；另有 `mode_off`、`mode_live` 两个操作改 owner 的模式，Home 自己从不发起，现在也没有发起它们的按钮（与设置相同、
不会自动恢复；`mode_live` 只能由 owner 在 Home 上发起；生效模式仍不超过部署变量 `MAILSORT_MODE`，上限低于正式时 `mode_live` 被拒绝）。正常发布走 main Actions（分支通过 `CI gate` 后按[合并绿色分支](../docs/ci-cd.md#merging-a-green-branch)合入），完成实际配置对账；
不会改变已保存模型、模式、提示词、额度或已有邮件。

- [设计与错误处理](docs/design.md)、[协作规则](AGENTS.md)
- [备份与恢复](docs/backup.md)、[验收](docs/verification.md)
- [P1–P4 初始化与未读整理](docs/priority-rollout.md)
- [根构建/依赖](../docs/bazel.md)、[CI/CD](../docs/ci-cd.md)

测试使用真实 workerd/SQLite 与假 Gmail/模型，覆盖分类结果和实际写入。交互式开发保持原 local-only 入口，
build/test/type/lint 等检查脚本委托 Bazel。当前提示词是业务输入，不是可随文档清理改写的说明文字。

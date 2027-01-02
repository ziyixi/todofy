# Tasks

个人任务与执行规划，有网页端和原生 [Mac 端](mac/README.md)，两端功能与界面[保持一致](parity/README.md)。
Tasks 拥有任务、项目、标签、历史、Plan、Focus、Goals 和 GTD。
Todofy 保留邮件，Tasks 的 Mail 页只在你确认转换时创建任务。

```sh
bazel test //tasks:check
bazel build //tasks
```

## 使用

- 主列表：Inbox、Today、Upcoming、搜索、项目/分区、标签、筛选和完成历史。子任务默认折叠，可原地展开、完成和拖动。
- 修改标签或项目名称时，已存筛选器里的同名 `@标签` 或 `#项目` 条件随之更新。若有多个项目同名，保留对其余同名项目的匹配。编辑器会指出找不到的标签或项目。
- Task/Subtask 表达结果；Step 表达可执行动作，不出现在普通任务列表。Standalone 安排任务本身，Quick 是短独立动作；Routine 完全由循环规则（Repeat）自动派生，不进入周/月规划。
- Plan：候选看板、完整宽度的 Committed 区和周安排。拖到某天只改日队列，不改真实日期或 Deadline。
- Focus：当天执行、排序、计时和时间记录。正计时忘了停，走到预计时长的两倍会问「还在做吗？」，选一个时长再记，不会记成几个小时；没回答就在别处完成的，先按预计时长记，记录里写着钟走了多久，点一下改成全算。支持迷你计时窗，周/月统计在 GTD。从耗时统计打开某一天时默认显示已完成的步骤，取消勾选 Completed 即可隐藏。
- Goals：年度 Objective/KR 与周 Bets、Tasks 的可选关联。Step 继承父任务关联，完成工作不会自动完成 KR。
- GTD：完成与耗时回顾，区分 Tasks、Steps 和 Routine；统计口径见[说明](docs/gtd.md)。

日历周从周日开始，未完成承诺在周六结束后回到候选；Plan 显示下一次是哪天，可以只把这一次改到别的日子。Deadline 的提前窗口和已完成的依赖会把任务浮现到
Parked 待安排，不发送定时提醒。保存主任务关闭详情；保存从父任务打开的子任务/Step 返回父任务。

可安装桌面 PWA，也可加到 iPhone 主屏：手机宽度下是底部标签栏（Inbox、Today、Upcoming、Focus、More）、
浮动＋按钮的快速新建、底部弹层的任务详情（下拉关闭）和下拉刷新。任务数据与写入仍需在线。
通知（侧栏的 Notifications，手机上在 More 里，逐台设备开启）：有时间的任务按设定提前量推送，每天早上推送 Today 摘要，图标角标是 Today 的数量；
Worker 自己发 Web Push（[设计](docs/design.md#reminders)），iPhone 需从主屏图标打开（iOS 16.4 起）才能开启。
提醒偏好保存失败后仍显示上次确认的值。设备列表在成功读取后才显示。
每日备份包括提醒偏好。重建后请在每台需要通知的设备上重新打开 Tasks，确认通知已开启。
评论、附件、协作指派、外部日历和语音不在本应用范围内。

## 边界和维护

Worker/D1 是权威状态；前端只用根 proto API。任务、规划属性和依赖共享同一个资源/etag。列表分页且有索引，
计时动画不轮询服务器。应用用 create-only TaskInbox 发提醒（来源是绑定里写的应用自己的名字，Tasks 不列名单；现在是自动化和一个私有应用）；私人 MCP 用声明的 TasksApi 权限，勾掉一步和计时的两个工具走只放行这两个方法的 AssistantApi（iPhone 小组件也用它们）。

新账户的空数据库会从最新完整备份[自动恢复](docs/backup.md#automatic-account-recovery)。恢复期间请稍后再读写任务。
已有任务数据的数据库不会被自动覆盖。

正常发布只走 main Actions（分支通过 `CI gate` 后按[合并绿色分支](../docs/ci-cd.md#merging-a-green-branch)合入）；
Mac 端由自己的工作流构建并发布为 GitHub Release。测试使用合成数据，覆盖真实 D1、请求重放、编辑、循环、父子关系、
拖动、计时和浏览器界面。

- [设计和界面](docs/design.md)、[批准的视觉基准](design-qa.md)、[协作规则](AGENTS.md)
- [Goals](docs/goals.md)、[GTD](docs/gtd.md)、[规划就绪与导航](docs/planning-readiness.md)
- [备份/恢复](docs/backup.md)、[验收边界](docs/verification.md)

从 Todoist 导入的任务 ID 和历史保持不变；没有代码再读写 Todoist。交互式本地开发先运行合成服务器
`node worker/test/runtime/dev-server.ts`（8798 端口），再用 `web/` 的 `dev` 命令打开页面，它把 `/api` 转给前者；
构建/检查脚本委托 Bazel。工具与依赖安装见[根指南](../docs/dependencies.md)。

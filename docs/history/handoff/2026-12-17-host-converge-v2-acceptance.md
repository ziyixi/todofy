# 收敛 v2 与带 agent 的 bundle 上线后的验收

Branch: none
Status: merged
Archived: 2026-12-17
Area: platform, vps
Check: actions: vps-drill.yml since=2026-12-16 branch=main min=1

## 为什么还开着

收敛 v2 与带主机 agent 的 bootstrap bundle 已合入（归档 `docs/history/handoff/2026-12-15-host-converge-v2.md`，系列
`handoff/host-converge-github.md` 的 PR 4）。分支上的演练构建并运行过这份 bundle，但 main 上的构建只有在合入之后才
第一次带完整历史与第一父链序号。合入次日起 main 上第一次成功的 `Clean VPS drill`（推送触发或每周一次）说明 main 的
bundle 构建与 `host_agent` 阶段照样通过，这个文件就由每日文档整理自动核销。

GitHub 操作 VPS：下面没有一步要谁在 VPS 上运行什么或在 VPS 会话里查看什么。

## 要看的

- main 上第一个运行了 `VPS bootstrap bundle` job 的 CI（只在 Newsletter 与平台镜像都发布时运行）成功：`package-vps`
  核对提交在 main 实时顶端的第一父链上，产物 `vps-bootstrap-<SHA>` 的 `sequence` 等于
  `git rev-list --count --first-parent <SHA>`。这一步失败会让那次 CI 失败、挡住它的发布：带着 job 日志回来修。
- 生产只多一份 bundle；agent 在 PR 9 的 `host-arm` 之前不会被启用，Fleet 上没有变化。

## Auto-archived

- 2026-12-17: probe satisfied (vps-drill.yml succeeded on 2026-12-16 (2 run(s) >= 1)).

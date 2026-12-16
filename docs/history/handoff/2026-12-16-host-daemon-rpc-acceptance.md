# 守护进程 RPC 与主机收敛挂载上线后的验收

Branch: none
Status: merged
Archived: 2026-12-16
Area: platform, vps
Check: actions: personal-cloud-reconcile.yml since=2026-12-16 branch=main event=schedule min=1

## 为什么还开着

守护进程的 `SetHostIntent`、`StartHostConverge` 与 `GetNodeStatus?view=host` 已合入（归档
`docs/history/handoff/2026-12-15-host-daemon-rpc.md`，系列 `handoff/host-converge-github.md` 的 PR 6）。这次平台发布
到达仍未启用 agent 的生产主机，带一个新的 hostPath 卷（父目录 `/var/lib/personal-cloud/host-converge`，
`DirectoryOrCreate`，读写与只读各挂一次）。合并次日起第一次成功的定时 Personal cloud reconcile 比对 VPS 无可修复漂移，
说明带新卷的 platform-runtime 已在节点上运行，这个文件就由每日文档整理自动核销。

GitHub 操作 VPS：下面没有一步要谁在 VPS 上运行什么或在 VPS 会话里查看什么，结果只从 GitHub 与 Fleet 读。

## 要看的

- 合并 SHA 的 Deploy 里平台与 Fleet 发布成功（`runtime.proto` 改动连带 Fleet，行为不变），Fleet 显示
  `platform-runtime` 在该 SHA 上 ready；新 Pod 起不来会让它停在 starting 或 degraded。
- 同一 SHA 的 Personal cloud reconcile 的 VPS 比对 clean；报可修复漂移时从 GitHub dispatch 它的 `operation=repair`，
  再等一次 clean。
- 同一次 main CI 是 PR 5 的 bundle 第一次真正发布：`VPS bundle publish`、`intent` 与只读核验按系列文件第 5 项核对。
- 之后 host converge v2 的下一次运行（`handoff/host-converge-v2-acceptance.md`）没有
  `CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`。
- 任何一条不满足：带着 Fleet 的状态码或 job 日志回来修，不在主机上手改。

## Auto-archived

- 2026-12-16: probe satisfied (personal-cloud-reconcile.yml succeeded on 2026-12-16 (1 run(s) >= 1)).

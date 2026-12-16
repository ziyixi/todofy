# 准入策略合规补丁上线后的验收

Branch: none
Status: merged
Archived: 2026-12-16
Area: platform, vps
Check: actions: personal-cloud-reconcile.yml since=2026-12-16 branch=main event=schedule min=1

## 为什么还开着

平台命名空间的准入策略已合入（归档 `docs/history/handoff/2026-12-15-platform-admission-policy.md`）。生产主机要到
`handoff/host-converge-github.md` 的 PR 9 才拿到策略本身；这次上线改变的只是每个平台 Pod 模板多了
`supplementalGroupsPolicy: Strict`。合并次日起第一次成功的定时 Personal cloud reconcile 比对 VPS 无可修复漂移，说明
带 Strict 的模板已在节点上运行，这个文件就由每日文档整理自动核销。

GitHub 操作 VPS：下面没有一步要谁在 VPS 上运行什么或在 VPS 会话里查看什么，结果只从 GitHub 与 Fleet 读。

## 要看的

- 平台与 Newsletter 的 VPS 发布到 ready。daemon 只核对 Newsletter 与自己的 digest，所以 ready 不说明每个 Deployment
  都换了带 Strict 的 Pod，下面两条才说明。
- 同一 SHA 的 Personal cloud reconcile 的 VPS 比对 clean；报可修复漂移时从 GitHub dispatch 它的 `operation=repair`，
  再等一次 clean。
- Fleet 显示 `newsletter`、`platform-runtime`、`codex-gateway`、`platform-services-tunnel`、`newsletter-config-sync`
  为 ready（节点拒绝的新 Pod 会让该行停在 starting 或 degraded），`platform-observer` 有新鲜观测，它与
  `platform-backup` 在发布后各成功运行一次；启用 KV store 时 `kv-store` 与它的两个 CronJob 同样。
- 任何一条不满足：带着 Fleet 的状态码回来修，不在主机上手改。

## Auto-archived

- 2026-12-16: probe satisfied (personal-cloud-reconcile.yml succeeded on 2026-12-16 (1 run(s) >= 1)).

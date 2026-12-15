# 主机收敛报告上线后验收

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: platform, vps, fleet
Check: actions: personal-cloud-reconcile.yml since=2026-12-16 branch=main event=schedule min=1

## 验收内容

系列 `handoff/host-converge-github.md` 的 PR 8 合入并发布 `platform`、`fleet` 与 `dashboard` 后：

1. `main` 上含本次平台发布的 `CI` 跑通 `VPS bundle publish`、`VPS host` intent/verify，`Deploy` 的 `VPS host converge` 在启用前正常打印 `HOST_UNARMED`。
2. `platform-observer` 在生产挂载 `/var/lib/personal-cloud/host-converge` 只读成功并持续上报，Fleet 正常接收 `host_converge` 且在启用前无误告警。
3. 下一次定时 `Personal cloud reconcile` 全绿。

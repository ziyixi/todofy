# 主机收敛报告上线后验收

Branch: none
Status: merged
Archived: 2026-12-16
Area: platform, vps, fleet
Check: actions: personal-cloud-reconcile.yml since=2026-12-16 branch=main event=schedule min=1

## 验收内容

系列 PR 8 与 PR 9 合入并完成首次生产收敛后，已完成机器侧验收：

1. `main` 上平台发布的 `CI` 跑通 `VPS bundle publish`、`VPS host` intent/verify，`Deploy` 的 `VPS host converge` 在启用前打印 `HOST_UNARMED`。
2. `Private administration` `operation=host-arm` 返回 `ARMED`，首次 `VPS host converge` 返回 `HOST_CONVERGED`，二次运行返回 `HOST_ALREADY_CONVERGED`，`Personal cloud reconcile` 核验 `armed=true intent=true converge=finished code=ALREADY_CONVERGED retry_streak=0`。

仍待自然运行 / owner 抽查：

3. 下一次定时 `Personal cloud reconcile` 全绿，且 owner 在 Fleet 页面确认 `cloudflared_platform`（活动槽位）为 active、`host_components` 为 current、`host_converge` 卡片正常无误告警。

## Auto-archived

- 2026-12-16: probe satisfied (personal-cloud-reconcile.yml succeeded on 2026-12-16 (1 run(s) >= 1)).

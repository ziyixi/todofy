# 工作流接线（系列 PR 7）上线后的验收

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: platform, vps
Check: actions: deploy.yml since=2026-12-16 branch=main min=1

## 为什么还开着

主机收敛工作流接线已合入（归档 `docs/history/handoff/2026-12-15-host-wiring.md`，系列 `handoff/host-converge-github.md` 的 PR 7）。在 PR 9 `host-arm` 启用生产主机 agent 之前，生产主机仍处于未武装状态。合并次日起在 `main` 下一次平台发布验证以下行为后由每日文档整理或 PR 9 核销：

## 要看的

- `main` CI 的 `VPS bundle publish`、`Sign the host converge intent` 与 `Verify the signed bundle` 全部成功（`verify` 打印 notice `VERIFIED`，意图产物正常上传与读取）。
- Deploy 的 `VPS host converge` job 成功将意图存入守护进程，并在未启用 agent 的生产主机上打印 `HOST_UNARMED`（不阻塞 Deploy 与后续私有通道）。
- `Personal cloud reconcile` 的 VPS 只读检查打印 `VPS host` 状态 notice，且 `Require resolved infrastructure drift` 保持通过。

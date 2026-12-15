# 升级桥验收：收敛之后第一次自然的 cloudflared 升级

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: platform, vps
Check: owner: after the host converge, let the first natural Renovate cloudflared bump merge and deploy, then confirm its VPS release is ready, the upgrade helper's status says committed SWITCHED, and Fleet shows no host_component_outdated

## 为什么还开着

主机 connector 升级桥（归档 `docs/history/handoff/2026-12-15-connector-upgrade-bridge.md`）已合入，但**生产上从没执行过**：
生产主机还没跑宿主组件收敛（`handoff/vps-host-ab-converge.md`），收敛写下协议标记之前，daemon 的 `connector` 检查点
直接放行，主机不变。这一项在收敛之后才可能验收。

## 验收步骤

1. 先完成 `handoff/vps-host-ab-converge.md`（收敛这时也放上静态助手、目录属主、已提交历史和协议标记）。收敛回答
   `converged` 后，下一次成对的 Newsletter 与平台发布在 `connector` 检查点会请求同一个钉住构建，助手应答
   `committed`/`ALREADY_ACTIVE`，主机不变。
2. 按那份 follow-up 的第 6 步，每周依赖运行开始批准 "VPS host binaries" 组。第一次合入的 cloudflared 新 pin 随它的
   `VPS deploy` 到主机：发布停在 `verifying`/`connector` 期间，root 的助手把新构建放进另一个槽位、过健康门、停旧槽位，
   部署客户端下一次经新 connector 的轮询让 daemon 回写确认，助手提交。
3. 验收：这次 `VPS deploy` 显示 ready；Fleet 上 `cloudflared_platform` 为 active，host components 为 current，没有
   `host_component_outdated`；在 owner VPS bootstrap 会话里看助手的状态（`status/status.json` 或
   `journalctl -u cloudflared-platform-upgrade.service` 的 `connector_upgrade` 行）为 `committed`、`SWITCHED`。
4. 状态是 `rolled_back`（`HEALTH_*`、`UNCONFIRMED`、`INTERRUPTED`）或 `refused`、`failed` 时，主机仍在上一个构建上：
   带着状态和代码回来修，不要手改主机；需要时可以用当前接受发布的 bundle 再跑一次收敛把 connector 带到 pin。
   `cloudflared-platform-upgrade.path` 为 `failed`（助手撞了启动上限）时同样：收敛会解开上限并重启 `.path`。

## 私有侧要做的事（只在私有仓库里做）

- 私有发布用的 K3s API 调用（经 `tcp://127.0.0.1:6443` 入口的长连接，例如等待滚动发布）在 connector 换槽位时可能断流：
  它们要容忍断流并重试，不靠冻结窗口避开公开的 VPS 发布。这一条是推断，没有实测。
- 私有仓库里写着“主机 connector 只经收敛更新”的那条 fleet 规则要改成：收敛到升级桥之后，connector 随 VPS 发布更新，
  K3s 仍只经收敛。

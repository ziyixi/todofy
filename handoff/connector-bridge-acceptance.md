# 升级桥验收：收敛之后第一次自然的 cloudflared 升级

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: platform, vps
Check: owner: after Fleet reports the GitHub-driven host converge done, let the first natural Renovate cloudflared bump merge and deploy, then confirm in GitHub that its VPS release is ready, that the deploy daemon's node status shows the helper's answer committed SWITCHED, and on Fleet that there is no host_component_outdated

## 为什么还开着

主机 connector 升级桥（归档 `docs/history/handoff/2026-12-15-connector-upgrade-bridge.md`）已合入，但**生产上从没执行过**：
生产主机还没跑宿主组件收敛（`handoff/vps-host-ab-converge.md`），收敛写下协议标记之前，daemon 的 `connector` 检查点
直接放行，主机不变。这一项在收敛之后才可能验收。

**GitHub 操作 VPS。** 下面没有一步要谁在 VPS 上运行什么或在 VPS 会话里查看什么：助手的答复从部署守护进程的节点状态
（`GetNodeStatus.host`，`handoff/host-converge-github.md` 的 PR 6）、GitHub 上那次 `VPS deploy` 的 job 日志和 Fleet 读。

## 验收步骤

1. 先完成 `handoff/vps-host-ab-converge.md`（收敛这时也放上静态助手、目录属主、已提交历史、协议标记和主机锁）。Fleet 报告
   收敛完成后，下一次成对的 Newsletter 与平台发布在 `connector` 检查点请求同一个钉住构建，助手答 `committed`/
   `ALREADY_ACTIVE`，主机不变。
2. 按那份 follow-up 的第 5 步，每周依赖运行开始批准 "VPS host binaries" 组。第一次合入的 cloudflared 新 pin 随它的
   `VPS deploy` 到主机：发布停在 `verifying`/`connector` 期间，root 的助手把新构建放进另一个槽位、过健康门、停旧槽位，
   部署客户端下一次经新 connector 的轮询让 daemon 回写确认，助手提交。
3. 验收：这次 `VPS deploy` 显示 ready；节点状态里助手的答复为 `committed`、`SWITCHED`；Fleet 上 `cloudflared_platform` 为
   active，host components 为 current，没有 `host_component_outdated`。
4. 答复是 `rolled_back`（`HEALTH_*`、`UNCONFIRMED`、`INTERRUPTED`）或 `refused`、`failed` 时，主机仍在上一个构建上：带着
   答复和代码回来修，不手改主机。`HOST_BUSY` 只说明当时有收敛、安装或恢复在跑，daemon 会在催促内再问；催促用完仍忙，
   下一次发布再问。需要时由 GitHub 驱动的收敛用当前已接受发布的 bundle 把 connector 带到 pin；它也会解开
   `cloudflared-platform-upgrade.path` 撞上的启动上限并重启 `.path`。

## 私有侧要做的事（只在私有仓库里做）

- 私有发布通道的 K3s API 调用（经 `tcp://127.0.0.1:6443` 入口的长连接，例如等待滚动发布）在 connector 换槽位时可能断流：
  它们要容忍断流并重试，不靠冻结窗口避开公开的 VPS 发布。这一条是推断，没有实测。
- 私有仓库里写着“主机 connector 只经收敛更新”的那条 fleet 规则要改成：收敛到升级桥之后，connector 随 VPS 发布更新，
  K3s 仍只经收敛。

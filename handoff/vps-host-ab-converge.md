# 生产主机跑一次宿主组件收敛（由 GitHub 驱动）；之前不批准 VPS host binaries 组和 K3s 条目

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: platform, vps
Check: owner: once handoff/host-converge-github.md is done, approve in GitHub the production run of the converge that the agent-dispatched Private administration host-arm starts, then confirm on Fleet that the host converge is done

## 为什么还开着

主机 connector 的 A/B 槽位与升级桥（归档 `docs/history/handoff/2026-12-14-connector-ab-and-renovate.md`、
`docs/history/handoff/2026-12-15-connector-upgrade-bridge.md`）已合入，但生产主机仍是 A/B 之前的形态：只跑单一的
`cloudflared-platform.service`，没有 `active-slot` 标记。已安装的主机换 bundle 时 `install.py` 拒绝，`recover.py` 也不在两种
形态之间迁移；只有收敛（`tools/vps-bootstrap/converge.py`）能迁移，**而生产主机还没有运行过它**，所以主机的 cloudflared
和 K3s 在收敛之前没有升级路径。主机的 kubectl 就是 K3s 自带的 `k3s kubectl`；`versions.json` 里的 `kubectl` 不装到任何
地方，改它不会改变主机。

**GitHub 操作 VPS。** 生产收敛由 GitHub 经主机 agent 驱动，这套机制由后续 PR 系列加上（`handoff/host-converge-github.md`）。
下面没有一步要谁在 VPS 上运行什么，或在 VPS 会话里查看什么；结果只从 Fleet、部署守护进程的节点状态和 GitHub job 日志读。

## 不要批准的东西

在 Fleet 报告这次收敛完成之前，每周依赖运行不得在 Dependency Dashboard 上批准 Renovate 的 "VPS host binaries" 组
（`platform/versions.json` 里的 host `cloudflared`，以及不装到任何地方的 `kubectl`），也不得批准组外单列的 K3s 条目
（`k3s-io/k3s`，每个小版本一条）。一旦合并，observer 镜像带上新的 pin，主机组件比 pin 旧，Fleet 报
`host_component_outdated`；在第一次收敛之前，这条提醒没有已验证的办法消掉。
[依赖升级](../docs/dependency-upgrades.md) 那一行写着同样的暂停。这是先后顺序，不是时间窗口。

## 剩下的步骤

1. 等 `handoff/host-converge-github.md` 列的 PR 系列合入：收敛 job 在 GitHub 上从当前已接受发布的 bundle 驱动主机 agent，
   与 VPS 发布同在 `vps-production` 并发组。
2. 第一次启用：系列合入后，由 agent 在 GitHub 上 dispatch 一次 Private administration 的 `host-arm` 操作；owner 只在
   GitHub 上批准 production 环境。之后的收敛由 main 上的工作流驱动，谁都不登录主机。
3. 读结果（GitHub job 日志的最后一行、守护进程节点状态的 `host` 部分、Fleet）：
   - `converged`：完成。pin 自 2026-10 没变，预计只迁移布局（`layout: migrated`，`connector`、`k3s` 为 `current`），并载入
     新的 observer AppArmor profile。带 `"finish": "incomplete"` 时主机已收敛、只差写记录，由 GitHub 侧的 `--rollback`
     补写。
   - `already_converged`：什么都没改。
   - `rolled_back`：主机已回到原样，带着 `error_code` 回来修；带 `"k3s": "kept_pinned"` 时 K3s 留在固定版本（已记录，
     恢复接受它）。
   - `failed` 加 `remaining`：回滚没做完，原件保留，下一次收敛拒绝（`CONVERGE_PREVIOUS_RUN_INCOMPLETE`），由 GitHub 侧的
     `--rollback` 收尾；`remaining` 里有 K3s 二进制路径时带着输出回来修。
   - 改动之前就拒绝（主机没变）：`CONVERGE_HOST_BUSY`（升级助手、安装或恢复正持有主机锁：之后再跑）、
     `CONVERGE_UPGRADE_HELPER_RUNNING`（助手 15 s 后仍在跑）、`CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED` 与
     `CONVERGE_CONNECTOR_SHA_CONFLICT_REVIEW_REQUIRED`（pin 越过升级桥的已提交历史：要更新的 bundle 或评审）、
     `CONVERGE_CONNECTOR_HISTORY_INVALID`、`HOST_LOCK_INVALID`（锁文件不是 root 的普通文件）、
     `CONVERGE_K3S_CONFIGURATION_REVIEW_REQUIRED`、
     `CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`、`CONVERGE_CLUSTER_UNAVAILABLE`、其他 `CONVERGE_*_REVIEW_REQUIRED`、
     `CONVERGE_MARKER_INVALID`、`RECOVERY_BUNDLE_NOT_CURRENT_ACCEPTED`。都不手改主机，带着错误码回来修。
4. 验收：Fleet 上 `cloudflared_platform` 为 active（来自活动槽位），host components 为 current，没有
   `host_component_outdated`；节点状态报告主机已收敛；再跑一次收敛回答 `already_converged`。
5. 然后删掉 [依赖升级](../docs/dependency-upgrades.md) 那一行的暂停句子，归档本文件。从这时起每周依赖运行可以批准
   "VPS host binaries" 组与下一个 K3s 小版本条目：新的 K3s pin 由 GitHub 驱动的收敛用对应发布的 bundle 带到主机；新的
   cloudflared pin 随它的 VPS 发布经升级桥到主机（验收见 `handoff/connector-bridge-acceptance.md`）。收敛让 K3s 一次最多
   前进一个小版本、从不降级（跳过小版本或更旧的 pin 在改动前回答 `CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`）；Renovate
   把 K3s 移出该组、每个小版本一个 Dashboard 条目（`groupName: null` 加 `separateMultipleMinor`），每周依赖运行一次只批准
   下一个小版本，收敛后再升下一个；真正的保护是收敛的版本差检查。

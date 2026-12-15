# 生产主机跑一次宿主组件收敛；之前不批准 VPS host binaries 组

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: platform, vps
Check: owner: run converge.py once in the owner VPS bootstrap session with the first platform release bundle that carries it

## 为什么还开着

主机 connector 的 A/B 槽位与升级桥（归档 `docs/history/handoff/2026-12-14-connector-ab-and-renovate.md`）写着
"Remaining: None"，但生产主机仍是 A/B 之前的形态：只跑单一的 `cloudflared-platform.service`，没有 `active-slot`
标记。已安装的主机换 bundle 时 `install.py` 拒绝，`recover.py` 也不在两种形态之间迁移。收敛脚本
`tools/vps-bootstrap/converge.py` 已经合入（归档 `docs/history/handoff/2026-12-14-host-converge.md`），**但生产主机还没有
运行过它**，所以主机的 host cloudflared 和 k3s 在 owner 跑它之前仍没有升级路径。主机的 kubectl 就是 K3s 自带的
`k3s kubectl`；`versions.json` 里的 `kubectl` 不装到主机或任何地方，改它不会改变主机。

## 不要批准的东西

在下面的收敛跑完之前，每周依赖运行不得在 Dependency Dashboard 上批准 Renovate 的 "VPS host binaries" 组
（`platform/versions.json` 里的 host `cloudflared`、`k3s`，以及不装到任何地方的 `kubectl`）。一旦合并，observer
镜像带上新的 pin，主机组件比 pin 旧，Fleet 报 `host_component_outdated`；在主机跑过第一次收敛之前，这条提醒没有已验证的
办法消掉。
[依赖升级](../docs/dependency-upgrades.md) 那一行写着同样的暂停。这是先后顺序，不是时间窗口。

## 剩下的步骤

1. 等收敛合入之后的第一次平台发布：恢复和收敛只接受当前已接受发布的 bundle。
2. owner 在既有的 owner VPS bootstrap 会话里，用这次发布的 bundle 跑一次收敛（命令与结果见
   [VPS bootstrap](../tools/vps-bootstrap/README.md#converge)、[重建](../docs/rebuild.md#宿主组件收敛)）。pin 自 2026-10
   没变过，预计只迁移布局（`layout: migrated`，`connector`、`k3s` 为 `current`），同时载入新的 observer AppArmor profile
   （放行槽位 `a`、`b` 两个实例的属性读取）。结果是 `rolled_back` 或 `failed` 时主机回到原样（或按输出跑 `--rollback`），
   带着错误码回来修，不要手改主机。
3. 验收：Fleet 上 `cloudflared_platform` 为 active（来自活动槽位），host components 为 current，没有
   `host_component_outdated`。再跑一次收敛应回答 `already_converged`。
4. 然后删掉 [依赖升级](../docs/dependency-upgrades.md) 那一行的暂停句子，归档本文件；从这时起每周依赖运行可以批准
   "VPS host binaries" 组，合入的新 pin 由 owner 用对应发布的 bundle 再跑一次收敛带到主机上。收敛让 K3s 一次最多前进
   一个小版本、从不降级（跳过小版本或更旧的 pin 在改动前回答 `CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`）；暂停期间
   K3s 若已经出了不止一个新的小版本，每周依赖运行先把 `k3s` 改成下一个小版本，收敛后再升下一个。K3s 新版本放到位后的
   失败不会自动降级：结果带 `"k3s": "kept_pinned"`，节点不 Ready 时是 `failed` 且 `remaining` 有 `k3s.service`，
   要 owner 查看 K3s。

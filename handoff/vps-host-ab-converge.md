# 生产主机跑一次 A/B converge；之前不批准 VPS host binaries 组

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: platform, vps
Check: owner: after the A/B converge change lands, run it once in an owner VPS bootstrap session

## 为什么还开着

主机 connector 的 A/B 槽位与升级桥（归档 `docs/history/handoff/2026-12-14-connector-ab-and-renovate.md`）写着
"Remaining: None"，但生产主机仍是 A/B 之前的形态：只跑单一的 `cloudflared-platform.service`，没有 `active-slot`
标记。全新安装才会得到 A/B；已安装的主机换 bundle 时 `install.py` 拒绝，`recover.py` 也不在两种形态之间迁移
（归档 `docs/history/handoff/2026-12-14-host-ab-guard.md` 只让它在 A/B 主机上不再启动单一单元）。所以生产主机的
host cloudflared、k3s 和 kubectl 现在没有升级路径。

## 不要批准的东西

在下面的 converge 跑完之前，每周依赖运行不得在 Dependency Dashboard 上批准 Renovate 的 "VPS host binaries" 组
（`platform/versions.json` 里的 host `cloudflared`、`k3s`、`kubectl`）。一旦合并，observer 镜像带上新的 pin，主机组件
比 pin 旧，Fleet 报 `host_component_outdated`，变成只有 owner 能处理的运维事项，而主机没有任何办法把它消掉。
[依赖升级](../docs/dependency-upgrades.md) 那一行写着同样的暂停。这是先后顺序，不是时间窗口。

## 剩下的步骤

1. 合入把 `recover.py` 扩成认识 A/B 的 converge 的改动：把单一单元迁到 `@a` 槽位、装好 `.path` 单元和升级 helper、
   把 cloudflared、k3s、kubectl 换成 `platform/versions.json` 钉住的版本。
2. 等它之后的第一次平台发布：恢复和 converge 只接受当前已接受发布的 bundle。
3. owner 在既有的 owner VPS bootstrap 会话里，用这次发布的 bundle 跑一次 converge。它同时载入新的 observer AppArmor
   profile（放行槽位模板 `cloudflared-platform@.service` 的 `a`、`b` 两个实例的属性读取）；已安装主机只经 owner 运行的恢复拿到它。
4. 验收：Fleet 上 `cloudflared_platform` 为 active（来自活动槽位），host components 为 current，没有
   `host_component_outdated`。
5. 然后删掉 [依赖升级](../docs/dependency-upgrades.md) 那一行的暂停句子，归档本文件；从这时起每周依赖运行可以批准
   "VPS host binaries" 组。

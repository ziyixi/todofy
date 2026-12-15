# 生产主机跑一次宿主组件收敛；之前不批准 VPS host binaries 组和 K3s 条目

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: platform, vps
Check: owner: dispatch one platform release after the converge merges, then run converge.py once in the owner VPS bootstrap session with that run's bundle

## 为什么还开着

主机 connector 的 A/B 槽位与升级桥（归档 `docs/history/handoff/2026-12-14-connector-ab-and-renovate.md`）写着
"Remaining: None"，但生产主机仍是 A/B 之前的形态：只跑单一的 `cloudflared-platform.service`，没有 `active-slot`
标记。已安装的主机换 bundle 时 `install.py` 拒绝，`recover.py` 也不在两种形态之间迁移。收敛脚本
`tools/vps-bootstrap/converge.py` 已经合入（归档 `docs/history/handoff/2026-12-14-host-converge.md`），**但生产主机还没有
运行过它**，所以主机的 host cloudflared 和 k3s 在 owner 跑它之前仍没有升级路径。主机的 kubectl 就是 K3s 自带的
`k3s kubectl`；`versions.json` 里的 `kubectl` 不装到主机或任何地方，改它不会改变主机。

## 不要批准的东西

在下面的收敛跑完之前，每周依赖运行不得在 Dependency Dashboard 上批准 Renovate 的 "VPS host binaries" 组
（`platform/versions.json` 里的 host `cloudflared`，以及不装到任何地方的 `kubectl`），也不得批准组外单列的 K3s 条目
（`k3s-io/k3s`，每个小版本一条）。一旦合并，observer 镜像带上新的 pin，主机组件比 pin 旧，Fleet 报
`host_component_outdated`；在主机跑过第一次收敛之前，这条提醒没有已验证的办法消掉。
[依赖升级](../docs/dependency-upgrades.md) 那一行写着同样的暂停。这是先后顺序，不是时间窗口。

## 剩下的步骤

收敛、恢复都只接受**当前已接受发布**的 bundle，而 bundle 只由 main 上的 Newsletter 与平台发布生成（`VPS bootstrap bundle`
job，artifact `vps-bootstrap-<完整SHA>`，保留 30 天）。只改 `tools/vps-bootstrap/*.py` 或 AppArmor profile 的合并不选中
这类发布（它们不在 `//platform:release` 的闭包里），所以收敛合入后不会自己产生带它的 bundle；把它们加进闭包会让每次安装器
改动都重新发布 Newsletter 与平台工作负载，本分支没有这样做。下面的 `$cloud_repo` 是[重建第 2 步](../docs/rebuild.md#2-填两份配置)
设的仓库名。owner 的路径是：

1. 收敛合入 main 后，避开 Newsletter 的每日运行，触发一次平台发布（与 Newsletter 成对发布，会重新部署这两组工作负载；
   需要 `VPS_DEPLOY_ENABLED=true` 和 production 环境审批）：

   ```sh
   gh workflow run ci.yml --ref main -R "$cloud_repo" -f app=platform
   ```

2. 找到这次运行的 ID 与完整 SHA。`gh workflow run` 在 GitHub 登记运行之前就返回，所以等几秒再列出自己最近的手动运行，
   选 `createdAt` 晚于第 1 步触发时间的那一次（没列出来就再等几秒重跑）：

   ```sh
   gh run list -R "$cloud_repo" --workflow ci.yml --branch main --event workflow_dispatch \
     --user "$(gh api user -q .login)" -L 3 --json databaseId,headSha,createdAt,status
   ```

   等它的 `VPS deploy` 显示 ready，`VPS bootstrap bundle` job 成功，同 SHA 的 `Personal cloud reconcile` 通过；
   这时它就是当前已接受发布。第 3、4 步要在下一次 Newsletter 或平台发布之前做完：之后这个 bundle 不再是当前接受发布
   （`RECOVERY_BUNDLE_NOT_CURRENT_ACCEPTED`），改用那次发布的 bundle。
3. 下载它的 bundle，经 owner 自己信任的通道传到 VPS：

   ```sh
   gh run download <运行ID> -R "$cloud_repo" -n vps-bootstrap-<完整SHA> -D <目录>
   ```

4. 在既有的 owner VPS bootstrap 会话里跑一次收敛（命令与结果另见
   [VPS bootstrap](../tools/vps-bootstrap/README.md#converge)、[重建](../docs/rebuild.md#宿主组件收敛)）：

   ```sh
   /usr/bin/python3 -E -s <新 bundle>/installer/converge.py --installed-bundle <原安装 bundle> --bundle <新 bundle>
   ```

   结果的含义：
   - `converged`：完成。pin 自 2026-10 没变过，预计只迁移布局（`layout: migrated`，`connector`、`k3s` 为 `current`），
     同时载入新的 observer AppArmor profile（放行槽位 `a`、`b` 两个实例的属性读取）。带 `"finish": "incomplete"` 时
     主机已收敛、只差写记录：跑 `converge.py --rollback`，它只补写记录并回答 `converged`。
   - `already_converged`：什么都没改。
   - `rolled_back`：主机已回到原样，带着 `error_code` 回来修；带 `"k3s": "kept_pinned"` 时 K3s 留在固定版本上
     （已记录，恢复接受它），其余已回去，修好后再跑一次收敛。`CONVERGE_K3S_INVOCATION_UNKNOWN`（systemd 读不出
     `k3s.service` 的运行 ID 与状态）在换 K3s 之前停下，K3s 没变；固定版本二进制放到位之后才读不到时，K3s 留在固定版本
     （`kept_pinned`），回滚重启它（磁盘上只有固定版本）。
   - `failed` 加 `remaining`：回滚没做完，原件保留，下一次收敛会拒绝（`CONVERGE_PREVIOUS_RUN_INCOMPLETE`）；按输出处理后跑
     `converge.py --rollback`。`remaining` 有 `k3s.service` 时先查看 K3s（节点没 Ready，或 systemd 说不出 K3s 怎样在跑：
     这时回滚不重启它）：`--rollback` 再等节点 Ready，只在 K3s 换二进制后没再启动过或没在运行时才重启它。
     `remaining` 有 K3s 二进制的路径时，它既不是固定版本也不是原来的构建：不要手改，带着输出回来修。
   - 改动之前就拒绝的错误码（主机没变）：`CONVERGE_K3S_CONFIGURATION_REVIEW_REQUIRED`（主机的 `k3s.service` 或
     `config.yaml` 不是 bundle 渲染的那份）、`CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`（K3s pin 跳过小版本或更旧）、
     `CONVERGE_CLUSTER_UNAVAILABLE`（K3s 二进制已是固定版本，但 API 在期限内说不出节点：先查看 K3s 再跑）、
     其他 `CONVERGE_*_REVIEW_REQUIRED`（二进制或单元文件既不是原安装的、上次收敛的，也不是 bundle 的）、
     `CONVERGE_MARKER_INVALID`（收敛记录不是 root 的 0600 文件或读不了）、
     `CONVERGE_UPGRADE_HELPER_RUNNING`（升级助手正在跑：等它跑完，最多它单元的 `TimeoutStartSec`，再跑）、
     `RECOVERY_BUNDLE_NOT_CURRENT_ACCEPTED`（不是当前已接受发布的 bundle：回到第 2 步核对）。都不要手改主机，带着错误码回来修。
5. 验收：Fleet 上 `cloudflared_platform` 为 active（来自活动槽位），host components 为 current，没有
   `host_component_outdated`。再跑一次收敛应回答 `already_converged`。
6. 然后删掉 [依赖升级](../docs/dependency-upgrades.md) 那一行的暂停句子，归档本文件；从这时起每周依赖运行可以批准
   "VPS host binaries" 组与下一个 K3s 小版本条目，合入的新 K3s pin 由 owner 按上面 1–4 用对应发布的 bundle 再跑一次收敛带到
   主机上；新的 cloudflared pin 随它的 VPS 发布经升级桥到主机（验收见 `handoff/connector-bridge-acceptance.md`）。收敛让 K3s 一次最多前进一个小版本、从不降级（跳过小版本或更旧的 pin 在改动前回答
   `CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`）；Renovate 把 K3s 移出该组、每个小版本单独一个 Dashboard 条目
   （`groupName: null` 加 `separateMultipleMinor`；按 Renovate 源码 `branch-name.ts`、`bucket.ts` 核对过，没有试运行），
   每周依赖运行一次只批准下一个小版本，收敛后再升下一个；真正的保护是收敛的版本差检查。

# 由 GitHub 驱动生产主机的宿主组件收敛（后续 PR 系列）

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: platform, vps
Check: owner: confirm in GitHub that PRs 2 to 9 below have merged and that one agent-dispatched Private administration host-arm run succeeded

## 为什么还开着

升级桥（归档 `docs/history/handoff/2026-12-15-connector-upgrade-bridge.md`，即本系列的 PR 1）冻结了
`contracts/connector-upgrade-v1`，并加上共享主机锁、收敛对已提交历史的核对和固定 `PATH`。生产主机的收敛
（`handoff/vps-host-ab-converge.md`）不由谁在 VPS 上手动运行：**GitHub 操作 VPS**。收敛由 GitHub 上的 job 经主机 agent
驱动，结果从 Fleet、部署守护进程的节点状态和 GitHub job 日志读。下面的 PR 依次合入，每个都过 `CI gate`；任何一步都不要
求谁在 VPS 上运行什么或在 VPS 会话里查看什么。

## 设计要点

方向与约束写在这里，细节（路径、字段、代码）由各 PR 的合同写死；任何一处都不要求谁登录 VPS。

- **意图。** `intent` job 算出规范意图的字节与它的 SHA-256，只为这个 audience 签一个 GitHub OIDC 令牌：令牌只证明这一份
  意图。`repository_id` 只认本仓库（改名或 fork 的不算），`source_sha` 是 main 上的提交，`bundle_sha256` 与
  `bundle_bytes` 是 agent 要取并核对的 bundle（PR 5 发布、带 attestation 的那份），`schema_version` 是 `host-converge-v1`
  的版本。
- **意图怎样到 root。** 仿 `connector-upgrade-v1` 的请求目录与 `.path` 单元：收敛 job（PR 7）经 VPS 发布用的同一条已鉴权
  路径调用守护进程的 `SetHostIntent`（规范意图与令牌）和 `StartHostConverge`（PR 6）；守护进程不解释令牌，只把它们一次
  rename 写进自己拥有的主机请求目录，root 的 `.path` 单元启动 agent。agent 核对令牌与意图、取 bundle 核对摘要与
  attestation、持共享主机锁（`connector-upgrade-v1` 规则 8）跑收敛或 `--rollback`，把结果写进 root 的状态目录；守护进程
  只读挂载它，经 `GetNodeStatus.host` 报告，Fleet 与 Home 从那里显示（PR 8）。
- **`sequence`。** 防重放：agent 在只有 root 可写的状态里记下已接受的最大序号，只接受更大的，所以旧意图（连同它的旧
  bundle）再交一次也不会让主机回退或重跑。
- **`epoch`。** 标识一次启用：`host-arm` 写下当前 epoch，agent 只接受等于它的意图，所以重新启用（例如重建主机）之前签出的
  意图全部作废，新 epoch 里的序号从头计。
- **第一次到位（PR 9 的待定决定）。** 没有 agent 的主机上谁都不登录，所以 agent 第一次到位只能由一次 GitHub dispatch
  （Private administration 的 `host-arm`，owner 只在 GitHub 上批准 production 环境）发起。PR 9 定具体机制，约束是：只放
  PR 5 发布、带 attestation 的 bundle 里的 agent，并按摘要核对；同时写下第一个 epoch 并启用 `.path` 单元；幂等，已启用的
  主机不重复启用；结果同样只从 Fleet、节点状态与 job 日志读。

## 剩下的 PR

2. **platform 命名空间的 admission policy。** 加固 platform 命名空间。
3. **合同 `host-converge-v1` 与 Go 主机 agent。** agent 只在核对过 GitHub OIDC 意图令牌之后运行一次收敛或 `--rollback`。
   令牌的 audience 是规范意图 `{schema_version, epoch, repository_id, source_sha, sequence, bundle_sha256, bundle_bytes}`
   的 SHA-256；合同写明令牌只由新的可复用工作流 `vps-host.yml` 里的 `intent` job 签发，该 job 在 `production` 环境中运行，
   由 `ci.yml` 在 main 上调用。合同带规范字节的 fixture，Go 与 Python 两侧读同一份。
4. **收敛 v2。** bootstrap bundle 带上 agent；收敛与 agent 都持有共享主机锁（`connector-upgrade-v1` 规则 8）。
5. **发布 bundle。** bundle 以 tag 发布进现有的公开 platform 包并带 attestation；加上 `intent` job。
6. **守护进程 RPC。** `SetHostIntent`、`StartHostConverge`，以及 `GetNodeStatus.host`（收敛与升级助手的最新答复）。
7. **工作流接线。** 收敛 job 与 VPS 发布同在 `vps-production` 并发组；它运行时私有发布通道延后。
8. **报告。** observer、Fleet 与 Home 报告主机收敛的状态与结果。
9. **`host-arm` 操作。** Private administration 新增 `host-arm`，第一次启用主机 agent。

## 系列合入之后

- 由 agent 在 GitHub 上 dispatch 一次 Private administration 的 `host-arm`；owner 只在 GitHub 上批准 production 环境。
  接着按 `handoff/vps-host-ab-converge.md` 读结果并验收，再按 `handoff/connector-bridge-acceptance.md` 验收升级桥。
- Renovate 的 "VPS host binaries" 组与 K3s 条目照旧暂停，直到 Fleet 报告这次收敛完成；这是先后顺序，不是时间窗口。
- 本系列里每个 PR 把自己的进展写进自己的 handoff 文件；这份只列顺序，PR 9 合入且第一次 `host-arm` 成功后归档。

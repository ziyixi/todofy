# 由 GitHub 驱动生产主机的宿主组件收敛（后续 PR 系列）

Branch: none
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: platform, vps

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
  rename 写进自己拥有的主机请求目录，root 的 `.path` 单元启动 agent。agent 核对令牌与意图、取 bundle 核对摘要、
  持共享主机锁（`connector-upgrade-v1` 规则 8）跑收敛或 `--rollback`，把结果写进 root 的状态目录；守护进程
  只读挂载它，经 `GetNodeStatus.host` 报告，Fleet 与 Home 从那里显示（PR 8）。
- **`sequence` 与 `epoch`。** `sequence` 是该提交在 main 第一父链上的序号，先后按 `(epoch, sequence)` 比较。agent 在只有
  root 可写的状态里记一个下限，只在收敛成功（converged 或 already_converged）时上调，重新启用也不降低它：低于下限的意图
  被拒；同一序号只认第一次见到的源提交与 bundle 摘要，所以重跑旧的 main 运行不会让主机回退。`epoch` 写在已安装的信任
  策略里，只在 main 历史被改写这类情况下由一个经评审的 PR 提高。
- **令牌与 bundle 的核对。** agent 用已安装的信任策略（从不用新 bundle 里带的那份）和在线取得的 JWKS 核对令牌的签发者、
  仓库、工作流、环境、提交与 audience，再对自己复制进 root 暂存区的字节算 SHA-256 并核对大小，所以守护进程和公开标签都
  不需要可信。主机上不跑 Sigstore；bundle 的 attestation 由 `host-arm` 和 CI 在 GitHub 一侧核对。
- **第一次到位。** 没有 agent 的主机上谁都不登录，所以 agent 第一次到位由一次 GitHub dispatch 发起：Private
  administration 的 `host-arm`（PR 9），由 agent 派发。它在 GitHub 一侧选出 main 上最近一次签发成功的 bundle 镜像并核对
  attestation，然后以管理身份在临时命名空间里跑一次按摘要固定的 Job，写入 agent、单元与信任策略并启用 `.path` 单元，
  最后派发一次 `vps-host.yml` 发起第一次收敛。它幂等：已启用的主机上只补回缺失的文件，从不降级，可作破窗修复。
  production 环境目前没有必需审批人，本系列不新增审批。结果同样只从 Fleet、节点状态与 job 日志读。

## 剩下的 PR

2. **platform 命名空间的 admission policy。** 加固 platform 命名空间。（已合入，归档
   `docs/history/handoff/2026-12-15-platform-admission-policy.md`；验收见 `handoff/platform-admission-policy-acceptance.md`。）
3. **合同 `host-converge-v1` 与 Go 主机 agent。**（已合入，归档
   `docs/history/handoff/2026-12-15-host-agent-contract.md`。）agent 只在核对过 GitHub OIDC 意图令牌之后运行一次收敛或 `--rollback`。
   令牌的 audience 是规范意图 `{schema_version, epoch, repository_id, source_sha, sequence, bundle_sha256, bundle_bytes}`
   的 SHA-256；合同写明令牌只由新的可复用工作流 `vps-host.yml` 里的 `intent` job 签发，该 job 在 `production` 环境中运行，
   由 `ci.yml` 在 main 上调用。合同带规范字节的 fixture，Go 与 Python 两侧读同一份。
4. **收敛 v2。** bootstrap bundle 带上 agent；收敛与 agent 都持有共享主机锁（`connector-upgrade-v1` 规则 8）。
   （已合入，归档 `docs/history/handoff/2026-12-15-host-converge-v2.md`；验收见 `handoff/host-converge-v2-acceptance.md`。）
5. **发布 bundle。** bundle 以 tag 发布进现有的公开 platform 包并带 attestation；加上 `intent` job。
   （已合入，归档 `docs/history/handoff/2026-12-15-host-bundle-publish.md`。）两个 job 在 PR 7 之前只告警、不让 CI 变红，
   Home 也不读 `vps_host`，所以 PR 7 开工时先看 main 上第一个跑了 `VPS bootstrap bundle` 的 CI：`VPS bundle publish`
   成功且 `vps-bundle-<SHA>` 的 attestation 能核对，`Verify the signed bundle` 的注解是 notice、码 `VERIFIED`，三个 job
   都没有超时取消，之后 Deploy 照常钉住 `platform`；不符就在 PR 7 里一起修。
6. **守护进程 RPC。** `SetHostIntent`、`StartHostConverge`，以及 `GetNodeStatus.host`（收敛与升级助手的最新答复）。
   （已合入，归档 `docs/history/handoff/2026-12-15-host-daemon-rpc.md`；验收见
   `handoff/host-daemon-rpc-acceptance.md`。）
7. **工作流接线。** 收敛 job 与 VPS 发布同在 `vps-production` 并发组；它运行时私有发布通道延后。
   （已合入，归档 `docs/history/handoff/2026-12-15-host-wiring.md`；验收见 `handoff/host-wiring-acceptance.md`。）
8. **报告。** observer、Fleet 与 Home 报告主机收敛的状态与结果。
   （已合入，归档 `docs/history/handoff/2026-12-15-host-converge-reporting.md`；验收见 `handoff/host-converge-reporting-acceptance.md`。）
9. **`host-arm` 操作。** Private administration 新增 `host-arm`，第一次启用主机 agent，并同步更新 `docs/rebuild.md` 与
   `tools/vps-bootstrap/README.md`。（已合入，归档 `docs/history/handoff/2026-12-15-host-arm.md`。）

## 结案结果

- 系列 PR 2–9 已全部合入 `main`。
- 由 agent 在 GitHub 上派发一次 `Private administration` `operation=host-arm`，返回 `PRIVATE_HOST_ARM=ARMED`（`mode=first`、`sequence=2309`）并自动派发 `VPS host converge`。
- 首次生产宿主收敛返回 `HOST_CONVERGED`；第二次 `VPS host converge` 返回 `HOST_ALREADY_CONVERGED`；`Personal cloud reconcile`（`operation=check`）核对守护进程状态为 `armed=true intent=true converge=finished code=ALREADY_CONVERGED holding=false agent=already_converged agent_code=ALREADY_CONVERGED retry_streak=0`。
- 升级桥后续验收见 `handoff/connector-bridge-acceptance.md`；Fleet 界面人工抽查与定时对账验收见 `handoff/host-converge-reporting-acceptance.md`。

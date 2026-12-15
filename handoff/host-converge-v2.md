Branch: claude/project-thread-299qaa-converge-v2
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

# 收敛 v2：bootstrap bundle 带上主机 agent（系列 PR 4）

本分支是 `handoff/host-converge-github.md` 里的 PR 4，基于 PR 3 的分支 `claude/project-thread-299qaa-host-agent`
（#771）。合入后生产只多一份内容不同的 bundle：bundle 带上 agent，收敛会装上 agent 的文件，但启用 agent 的只有 arm
（PR 9 的 `host-arm`），没有工作流签发意图（PR 5、PR 7），所以没有主机会运行 agent。任何一步都不要求谁在 VPS 上运行或
查看什么。

## 已完成

- **bundle 带上 agent。** `//platform:bootstrap_bundle` 多出 `installer/host-agent`（Bazel 构建的静态 linux-amd64
  二进制）、三个单元 `units/host-converge.*`、已提交的生产信任策略（`contracts/host-converge-v1/trust-policy-production.json`，
  在 bundle 里叫 `trust-policy.json`）、`sequence.json` 与 `arm-baseline.json`，都列在 `manifest.json` 里；
  `bundle_agent.py` 在构建时生成并核对它们，不进安装器。生产策略由 Python 测试按仓库配置重新生成后逐字节比较，Go 测试
  用 agent 自己的解析器读它。
- **sequence。** 经 `--define=TODOFY_BUNDLE_SEQUENCE` 进 Bazel：CI 在 main 上的 bundle job（`package-vps`）用完整历史
  传该提交在 main 第一父链上的序号；别的 ref 和不带这个 define 的构建都写哨兵 0，agent 不接受（`sequence_invalid`），
  收敛也拒绝（`CONVERGE_BUNDLE_UNSEQUENCED`）。
- **收敛 v2。** `converge.py` 接受合同写的 agent 路径（`--arm`、`--intent`、`--bundle`、`--lock-fd 3`、`--echo-fd 4`，
  以及 `--rollback --arm --lock-fd 3`）：用 arm 标记代替安装 bundle，从不打开发布账本，只写单元沙箱列出的路径，变更后经
  `--echo-fd 4` 等守护进程的回显，等不到就回滚（`CONVERGE_UNCONFIRMED`）。两条路径都按 arm 的写法装上 agent 的文件
  （`converge_agent.py`：agent 的新版本先过 `selftest`、信任策略、三个单元、`state/installed.json` 与缺少的目录），只在更高的
  `(epoch, sequence)` 时替换，从不改已装策略的种类、不降它的 epoch，也从不启用、停用或启动 agent 的单元；失败的运行把它们
  连同别的文件一起还原。收敛标记记下 bundle 的 `epoch`、`sequence` 与 `source_sha`。
- **clean-host 演练。** `vps-drill.yml` 用固定序号 100 渲染 bundle；`agent_inputs.py`（非 root）把 bundle 的生产策略换成本
  仓库、本分支、本事件的 drill 策略，写出两份 bundle tar（`bundle_tar.py`：确定的字节、固定的属主与时间）和它们的规范意图；
  一个步骤以 job 自己的 `id-token: write` 为每份意图签一个 OIDC 令牌（只写进本用户可读的文件，日志里屏蔽）。root 一步里
  新的 `host_agent` 阶段（`host_agent_drill.py`）排在 A/B 收敛之后、升级桥之前：先核对收敛装上的 agent 文件、属主、权限与
  `installed.json`，且什么都没启用；再用 drop-in 缩短回显等待，用已装的 agent 首次 arm；然后以守护进程的用户写请求：
  高一个序号的 bundle 在两次回显（`echoing`、`confirming`）后 `CONVERGED` 并装上改过的单元，同一请求重放得到逐字节相同的
  答复，arm 时的序号被 `below_floor` 拒绝，持主机锁时答 `HOST_BUSY`，放开后同一意图换新请求 ID 答 `ALREADY_CONVERGED`。
  A/B 收敛一段的监视列表加上 agent 的文件、目录与单元链接。
- **文档。** `tools/vps-bootstrap/README.md`（构建命令与哨兵、收敛的 agent 路径、"Host converge agent" 一节）、
  `tools/vps-bootstrap/drill/README.md`、合同 README 的澄清（收敛装文件但不启用、`request/`/`status/`/`state/` 缺少时由
  收敛建、收敛标记的键、哨兵被拒、生产策略文件与它的生成测试、演练自己渲染策略）、`docs/dependency-upgrades.md` 的
  "VPS host binaries" 一行。`docs/ci-cd.md` 不描述 `package-vps` 的参数，不用改。

## 待完成

1. 过 `CI gate`。Bazel 只在 CI 跑（本机磁盘紧张）：新 BUILD 目标（`//tools/vps-bootstrap/drill:agent_inputs`、
   `//tools/vps-bootstrap/drill/tests:test_host_agent_drill`）按已有写法手写，由分支 CI 核对。
2. 推送后看本分支的 `Clean VPS drill`：它是真实主机上的证据。`host_agent` 阶段的摘要行应为 `installed` 100、`armed`
   `first`、`converged` 101、`echoed` `["echoing","confirming"]`、`replay` `same_answer`、`below_floor` `BUNDLE_ROLLBACK`、
   `busy` `HOST_BUSY`、`free` `ALREADY_CONVERGED`；失败时诊断里有 agent 单元的状态与日志（只有代码与进度）。
3. PR 3 合入后把本分支 rebase 到 main。
4. 合入前最后一个提交把本文件移到 `docs/history/handoff/`（`Status: merged`），并把系列 handoff 的 PR 4 改为已合入。

## 合并顺序

在 #771（PR 3）之后；PR 3 合入后 rebase 到 main 再合。PR 5 起依赖本分支的 bundle 内容与 `sequence.json`。

## 实测证据

只有本机检查，真实主机上的证据是推送后的演练运行。

- 演练部分（本机 macOS，Python 3.14）：`test_host_agent_drill`（22 个：tar 的字节、顺序、属主、权限与合同
  `tar-cases.json` 的有效集合一致，意图与 audience 与合同 fixture 一致；`agent_inputs` 的 drill 策略、manifest 摘要、
  forward 只改 `sequence.json`、恢复单元与 manifest，非分支 ref、别的事件或提交、哨兵、仓库 ID 不符都被拒；
  `host_agent_drill` 对着一个模拟 agent 走完五个用例，并抓得到没回显第二次就 `CONVERGED`、回滚、重放又跑一次、无视主机
  锁；工作流的权限、序号 define、签名步骤与 root 步骤的参数）与 `test_drill`（25 个，含扩充后的监视列表核对）通过；
  `ruff check`、`ruff format --check` 干净；`test_python_types` 的检查对 drill 目录没有新发现。
- 在 agent 包的一份临时副本里（不提交）用 agent 自己的读取代码核对演练的输入：两份 tar 都过 `tarScanner.Scan`（含已装
  drill 策略下的 `CheckBundlePolicy`），意图是规范字节、audience 相符，`agent_inputs` 写出的 bundle 目录过 `readArmImage`。
- bundle 与收敛两部分的本地检查见各自的提交说明。

## 上线后检查

- main 上这次合入的 CI 产物 `vps-bootstrap-<sha>` 里 `sequence.json` 的 `sequence` 为正数，且与该提交在 main 第一父链上的
  序号相同。
- main 上的 `Clean VPS drill`（推送触发或每周一次）`host_agent` 阶段通过。
- 生产只多一份 bundle；VPS 上没有要运行的东西，agent 在 PR 9 的 `host-arm` 之前不会被启用。

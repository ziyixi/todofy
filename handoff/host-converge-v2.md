Branch: claude/project-thread-299qaa-converge-v2
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

# 收敛 v2：bootstrap bundle 带上主机 agent（系列 PR 4）

`handoff/host-converge-github.md` 的 PR 4，在 PR 3（#771）合入后的 main 上。合入后生产只多一份内容不同的 bundle：
收敛装上 agent 的文件，但启用 agent 的只有 arm（PR 9 的 `host-arm`），也没有工作流签发意图（PR 5、PR 7），所以没有
主机运行 agent。任何一步都不要求谁在 VPS 上运行或查看什么。

## 已完成

- **bundle 带上 agent。** `//platform:bootstrap_bundle` 多出静态 linux-amd64 的 `installer/host-agent`、三个
  `units/host-converge.*`、已提交的生产策略（`contracts/host-converge-v1/trust-policy-production.json`）、`sequence.json`
  与 `arm-baseline.json`，由构建时的 `bundle_agent.py` 生成并核对。sequence 经 `--define=TODOFY_BUNDLE_SEQUENCE`：只有
  main 上的 `package-vps` 用完整历史传第一父链序号，其余写哨兵 0，agent 与收敛都拒绝。构建拒绝非生产类的策略
  （`TRUST_POLICY_NOT_PRODUCTION`）与仓库名不是 `config/cloud.toml` 的策略（`TRUST_POLICY_REPOSITORY_MISMATCH`）。
- **生产策略的写入。** `python3 tools/vps-bootstrap/bundle_agent.py --repository-id <ID>` 按 `config/cloud.toml` 的仓库
  重写已提交的生产策略，保留已提交的 epoch（`--epoch` 只能调高）；`test_bundle_agent` 在不一致时给出这条命令；
  `docs/rebuild.md` 第 2 步在换仓库时运行它（ID 来自 `gh api repos/<仓库> --jq .id`）。
- **收敛 v2。** `converge.py` 接受合同的 agent 路径（`--arm --intent --bundle --lock-fd 3 --echo-fd 4` 与
  `--rollback --arm --lock-fd 3`）：用 arm 标记代替安装 bundle，不开发布账本，经 `--echo-fd 4` 等回显，等不到就回滚。
  两条路径都按 arm 的规则装 agent 的文件（`converge_agent.py`），从不启用、停用或启动它的单元；收敛标记记下 bundle 的点。
- **clean-host 演练。** `host_agent` 阶段（`host_agent_drill.py`）排在 A/B 收敛之后、升级桥之前：核对收敛装的文件且
  无一启用，用已装的 agent 首次 arm，再以 job 自己的 OIDC 令牌发真实请求（前进、重放、低于底线、主机忙、放开后已收敛）。
- **文档。** `tools/vps-bootstrap/README.md`（收敛一节不再指向 owner 会话）、`drill/README.md`、合同 README 的澄清、
  `docs/dependency-upgrades.md`、`docs/rebuild.md` 第 2 步。`vps-drill.yml` 不因只改合同 README 而触发。
- **整合。** 测试把收敛的错误码与合同 `converge-results.json` 对上；构建拒绝大于安装器单文件上限 16 MiB 的 agent
  （`HOST_AGENT_TOO_LARGE`）；BUILD 依赖补齐。

## 决定

owner 把细节交给实现者；以下已定。

- 只有 arm 启用 agent 的单元：收敛在 PR 9 之前就会在生产主机上运行，主机须保持未 arm。
- 已有的 `host-converge/` 目录属主或权限不对时收敛停下（`CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`）而不改回：那说明主机
  在别处被改过，悄悄改回会掩盖它。
- 更高的 bundle 带相同文件时收敛不重写 `installed.json`（arm 总写镜像的点）：每个 main 提交的序号都更高，按点重写会让
  每次发布的收敛都成为有改动的运行；更低的 bundle 由 agent 的底线与发布账本的顺序挡住。
- `--rollback --arm` 也要 `--lock-fd`：agent 路径上收敛从不自己拿锁。
- 手动路径读账本只加固读取（defensive、`trusted_schema=OFF`），不复制：只读一行；agent 路径不开账本。
- 演练固定序号 100：新主机上任何正数都行，固定值让摘要可比。演练在自己的日志里屏蔽令牌；合同写协议不屏蔽（`intent`
  job 要把令牌作为 job 输出传下去），两者不矛盾。
- `arm-baseline.json` 只收本 bundle 自己的版本与渲染（另加 K3s 固定节点地址前的形式与观察者已替代的版本），不收更早
  构建的摘要，以免放宽 arm 接受的范围。PR 9 的 `host-arm` 用 main 上最近签发的 bundle，并在 arm 前核对主机收敛标记的点
  等于该 bundle 的点，不等就不 arm。
- agent 不另加 `-s -w`：本机未裁剪构建约 11.9 MB；超限由构建检查在 CI 里失败。
- 构建只收生产类策略：主机第一次装上的策略类别不再改变，演练策略一旦进了生产 bundle，重建后的主机就只认演练的令牌。
  演练在构建之后才换上自己的策略，所以这条检查不影响它；`agent_inputs` 的同类核对保留作第二道。
- 仓库的数字 ID 与 epoch 只在已提交的生产策略里，不进 `config/cloud.toml`：改它会让 Newsletter、平台、Codex 网关与
  KV 存储的镜像全部重建、重新发布，而这两个值只有 agent 用。离线检查不知道 ID，由每次演练对照运行它的仓库核对
  （`DRILL_REPOSITORY_ID_MISMATCH`）。

## 待完成

1. 过 `CI gate`。Bazel 只在 CI 跑（本机磁盘紧张），手写的测试目标由分支 CI 核对：tests 的 `test_bundle_agent`、
   `test_converge_agent`、`test_converge_v2`、`test_converge_module`，drill 的 `test_host_agent_drill`，host-agent
   `go_test` 里的 `production_policy_test.go`，以及它们依赖的 `//tools/vps-bootstrap` 库（`bundle_agent`、
   `converge_agent`、`converge_inputs`、`converge_confirm`）。
2. 推送后本分支的 `Clean VPS drill` 必须是绿的再合入：`CI gate` 只跑测试，`//platform:bootstrap_bundle`（规则的新属性与
   `bootstrap_bundle.py`）和 drill 的 `agent_inputs` 都不是测试，合入前只有演练构建它们（合入后是 main 的 `VPS bootstrap
   bundle` job）。`host_agent` 摘要应为 `installed` 100、`armed` `first`、`converged` 101、`echoed`
   `["echoing","confirming"]`、`replay` `same_answer`、`below_floor` `BUNDLE_ROLLBACK`、`busy` `HOST_BUSY`、`free`
   `ALREADY_CONVERGED`；失败时诊断里有 agent 单元的状态与日志。
3. 合入前最后一个提交把本文件移到 `docs/history/handoff/`（`Status: merged`），并把系列 handoff 的 PR 4 改为已合入。

## 合并顺序

PR 3 已于 #771 合入，本分支在它之后的 main 上。PR 5 起依赖本分支的 bundle 内容与 `sequence.json`。

## 实测证据

只有本机检查；真实主机上的证据是推送后的演练。

- rebase 到 main 之后，macOS、Python 3.14（`uv run --locked`）：`tools/vps-bootstrap/tests` 252 个（含
  `test_repair_gate` 7 个）、演练测试 47 个通过；`test_converge`、`test_converge_agent`、`test_converge_v2`、
  `test_bundle_agent` 在 Python 3.12（Ubuntu 24.04 的版本）上 99 个通过。Go：`gofmt`、`go vet`（含 `GOOS=linux`）干净，
  agent 包 `go test` 通过。ruff 干净；`.github/scripts` 的 lint、类型（mypy 2.4.1）、工作流（actionlint、ShellCheck、
  zizmor）、Bazel CI、可见性、规则登记、工作流登记、reconcile 与重建一致性测试通过；`handoff_check`、`doc_links` 零问题。
  在本检出上运行策略写入命令，写出的字节与已提交的相同。
- 在 agent 包的临时副本里用 agent 自己的读取代码核对过演练的 tar、意图与 bundle 目录。
- 未在本机做：Bazel、真实 OIDC 令牌与 GitHub 公钥、systemd 沙箱下的 K3s、真实主机的 arm 基线。

## 上线后检查

- main 上这次合入的 CI 产物 `vps-bootstrap-<sha>` 里 `sequence.json` 的 `sequence` 为正，且等于该提交在 main 第一父链上
  的序号。
- main 上的 `Clean VPS drill`（推送触发或每周一次）`host_agent` 阶段通过。
- 生产只多一份 bundle；agent 在 PR 9 的 `host-arm` 之前不会被启用。

## 交给后续 PR

- PR 5：`intent` job 成为 `bundle_tar.py` 与意图渲染的第二个使用者时，把它们从 `drill/` 移到两边都可见的包，不复制。
- PR 9：上面 `arm-baseline.json` 一条的核对；`docs/rebuild.md` 加上重建后由 `host-arm` 启用 agent 的一步。

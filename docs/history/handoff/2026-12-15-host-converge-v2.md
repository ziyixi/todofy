Branch: claude/project-thread-299qaa-converge-v2
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: platform, vps

# 收敛 v2：bootstrap bundle 带上主机 agent（系列 PR 4）

`handoff/host-converge-github.md` 的 PR 4，在 PR 3（#771）合入后的 main 上。合入后生产只多一份内容不同的 bundle：
收敛装上 agent 的文件，但启用 agent 的只有 arm（PR 9 的 `host-arm`），也没有工作流签发意图（PR 5、PR 7），所以没有
主机运行 agent。任何一步都不要求谁在 VPS 上运行或查看什么。

## 已完成

- **bundle 带上 agent。** `//platform:bootstrap_bundle` 多出静态 linux-amd64 的 `installer/host-agent`、三个
  `units/host-converge.*`、已提交的生产策略（`contracts/host-converge-v1/trust-policy-production.json`）、`sequence.json`
  与 `arm-baseline.json`，由构建时的 `bundle_agent.py` 生成并核对。sequence 经 `--define=TODOFY_BUNDLE_SEQUENCE`：只有
  main 上的 `package-vps` 用完整历史传第一父链序号（本提交须在 main 实时 tip 的第一父链上），其余写哨兵 0，agent 与收敛
  都拒绝。构建拒绝非生产类的策略（`TRUST_POLICY_NOT_PRODUCTION`）与仓库名不是 `config/cloud.toml` 的策略
  （`TRUST_POLICY_REPOSITORY_MISMATCH`）。
- **生产策略的写入。** `python3 tools/vps-bootstrap/bundle_agent.py --repository-id <ID>` 按 `config/cloud.toml` 的仓库
  重写已提交的生产策略，保留已提交的 epoch（`--epoch` 只能调高）；`test_bundle_agent` 在不一致时给出这条命令；
  `docs/rebuild.md` 第 2 步在换仓库时运行它（ID 来自 `gh api repos/<仓库> --jq .id`）。
- **收敛 v2。** `converge.py` 接受合同的 agent 路径（`--arm --intent --bundle --lock-fd 3 --echo-fd 4` 与
  `--rollback --arm --lock-fd 3`）：用 arm 标记代替安装 bundle，不开发布账本，经 `--echo-fd 4` 等回显，等不到就回滚。
  两条路径都按 arm 的规则装 agent 的文件（`converge_agent.py`），从不启用、停用或启动它的单元；收敛标记记下 bundle 的点。
  改动前被停下答 `refused`/`CONVERGE_INTERRUPTED`，agent 答成可重试的 `TRANSPORT_UNCONFIRMED`（`interrupted`）；
  结果定下后的信号被忽略。
- **clean-host 演练。** `host_agent` 阶段（`host_agent_drill.py`）排在 A/B 收敛之后、升级桥之前：核对收敛装的文件且
  无一启用，用已装的 agent 首次 arm，再以 job 自己的 OIDC 令牌发真实请求（前进、重放、低于底线、主机忙、放开后已收敛）。
- **文档。** `tools/vps-bootstrap/README.md`（收敛一节不再指向 owner 会话）、`drill/README.md`、合同 README 的澄清、
  `docs/dependency-upgrades.md`、`docs/rebuild.md` 第 2 步与“宿主组件收敛”一节。只改合同 README 不触发 `vps-drill.yml`。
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

## 合并顺序

PR 3 已于 #771 合入，本分支在它之后的 main 上，经 #787 合入。PR 5 起依赖它的 bundle 内容与 `sequence.json`。

## 实测证据

- 分支 `CI gate` 通过（含上面手写的测试目标）。
- 分支的 `Clean VPS drill` 在第二轮审查修复后的提交上通过：`host_agent` 阶段为 `installed` 100、`armed` `first`、
  `converged` 101、`echoed` `["echoing","confirming"]`、`replay` `same_answer`、`below_floor` `BUNDLE_ROLLBACK`、`busy`
  `HOST_BUSY`、`free` `ALREADY_CONVERGED`；升级桥阶段与准入阶段照旧通过。修复前的一次演练开头报
  `DRILL_INPUT_OR_HOST_INVALID`，重跑通过；演练现在在这个码旁报出异常类与最内几帧的位置（不带消息），下次可直接定位。

- macOS、Python 3.14（`uv run --locked`）：`tools/vps-bootstrap/tests`、演练测试通过；Go：`gofmt`、`go vet` 干净，
  agent 包 `go test` 通过。ruff 干净；`.github/scripts` 的工作流 lint（actionlint、ShellCheck、
  zizmor）、工作流登记、Bazel CI、reconcile 与类型（mypy 2.4.1）测试通过；`handoff_check`、`doc_links` 零问题。
  策略写入命令写出的字节与已提交的相同。
- 在 agent 包的临时副本里用 agent 的读取代码核对过演练的 tar、意图与 bundle 目录。
- 本机未做的 Bazel、真实 OIDC 令牌与 GitHub 公钥、systemd 沙箱下的 agent 都由上面的分支 CI 与演练覆盖；生产主机的
  arm 基线要到 PR 9 的 `host-arm`。合入后的检查见 `handoff/host-converge-v2-acceptance.md`。

## 交给后续 PR

- PR 5：`intent` job 成为 `bundle_tar.py` 与意图渲染的第二个使用者时，把它们从 `drill/` 移到两边都可见的包，不复制。
- PR 9：上面 `arm-baseline.json` 一条的核对；`docs/rebuild.md` 加上重建后由 `host-arm` 启用 agent 的一步。

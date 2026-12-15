Branch: claude/project-thread-299qaa-host-agent
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: platform, vps

# 合同 host-converge-v1 与 Go 主机 agent（系列 PR 3）

本分支基于已合入升级桥（PR 1）与准入策略（PR 2）的 main，是 `handoff/host-converge-github.md` 里的 PR 3。只加合同、agent 代码与单元模板：没有
bundle 带上 agent，没有谁安装它的单元，也没有工作流签发意图，所以合入后任何主机都不变。

## 已完成

- 合同 `contracts/host-converge-v1`：意图的规范字节与 audience、请求目录里三个文件的读取规则、令牌的核对顺序（只认
  RS256，`kid` 从在线 JWKS 查，不查 `exp`/`nbf`，`iat` 最多超前 300 秒）、`production` 与 `drill` 两种在结构上互斥的信任
  策略、bundle tar 的规则与目标 T、`(epoch, sequence)` 的下限与 `seen`、运行的 15 步与中断恢复、收敛 v2 的接口
  （`--lock-fd 3`、`--echo-fd 4` 的变更后确认）、闭合的错误码表与各类的效果、重放、按 T 的预算、重试计数、arm 的矩阵、
  三个单元与 `verify`/`selftest`。已登记进 `contracts/README.md` 与 `contracts/BUILD.bazel` 的审计。集成时补写了实现
  落定的细节：意图的 `repository_id` 也须等于策略的、JWKS 里不可用的键被跳过、`verify` 打不开文件算用法错误、`converged`
  之后的回滚不打印结果但 STATE 已清仍算 `CONVERGED`、收敛标记的 `epoch`/`sequence` 键、arm 放开锁再排队恢复、Job 需要的
  挂载。
- fixtures：全部合成值；仅供测试的 RSA 密钥（JWK）与它的 JWKS；令牌用例保存头和载荷的原始字节，签好的令牌由
  `tokengen_test.go` 写入并核对。每个 fixture 都有测试读：不带 `-run`/`-skip`/`-fuzz` 的完整运行在有 fixture 没被读时失败；
  状态、arm 报告与拒绝按各自的 schema 校验（测试里一个只认这三份 schema 所用关键字的校验器，schema 用了别的关键字即失败）。
- Go agent `tools/vps-bootstrap/host-agent`（四个工作包已集成，无 TODO）：
  - WP1 意图、令牌、JWKS、信任策略的核对，`verify` 子命令，五个 fuzz 目标（意图、JWT、策略、JWKS、tar）。
  - WP2 请求文件的安全读取、暂存与 tar 解包、重放、下限与预算、状态写入。
  - WP3 运行编排、收敛子进程（锁 fd 3、echo fd 4）、SIGTERM 转发、echo、本地 connector 回退、lockout 与开机恢复。
  - WP4 arm 的两种模式、selftest、经 systemd 私有 socket 的 D-Bus。
  - 集成时的接口调整：`IDs` 分开用户与组（状态目录用守护进程的组）；待处理运行记下 `bundle_sha256`，中断后的答复带完整
    意图；`Agent.CheckPolicy` 取代对扫描器的类型断言；`Systemd.Queue` 进接口，arm 放开锁后排队恢复而不等待。
  - 测试用当前用户与组充当 root 和守护进程，所以 run、recover、arm、selftest 的测试在非 root 下全部真跑（只剩两个要 root
    才能建设备文件的用例跳过）。
  - 端到端测试：`run_e2e_test.go` 在临时根目录下先用真 arm 布好主机，再经 `cmdRun` 依次答复：确认后的收敛（守护进程回显
    两次随机数，connector 回退经 D-Bus 启动 slot b）、重放、`ALREADY_CONVERGED`、低于下限的 `BUNDLE_ROLLBACK`、
    `HOST_BUSY`、JWKS 503、守护进程不回显的 `TRANSPORT_UNCONFIRMED`、健康回滚、转发 SIGTERM 的中断回滚（期间锁由收敛
    持有）、两次后 `TARGET_EXHAUSTED`、留下 STATE 的 `CONVERGE_ROLLBACK_INCOMPLETE` 与之后的 `HOST_REVIEW_REQUIRED`。
    JWKS 由本地 TLS 服务以 GitHub 的主机名、只有测试信任的证书提供；收敛是遵守 SIGTERM 的 shell 脚本；systemd 在 D-Bus
    客户端之下伪造。`arm_e2e_test.go` 走 arm 的生命周期：首次 arm 的写入与 D-Bus 调用、selftest 通过、收敛、锁死、修复 arm
    清除锁死并排队恢复、`recover` 回滚、再次收敛、重复修复不降下限也不改文件。
- 评审修正（合同各节已同步）：恢复里收到的 SIGTERM 仍停止本次运行；收敛启动失败答 `HOST_STATE_INVALID`
  （`converge_start`）且不计预算；`request_id` 指向保留的暂存区答 `REQUEST_INVALID`；锁死主机上答复别的请求不再清掉
  arm 需要的待处理运行；正向运行后只要 STATE 还在就用保留的暂存区回滚一次，答复取正向行的映射；arm 两种模式都核对已
  安装信任策略的种类与 epoch，STATE 在而没有待处理运行（含重建的状态）时暂存镜像的 bundle；connector 回退把自动重启
  之间的 `activating` 算作没在运行；主机上较短的 bundle 带 `bundle_size`；单元沙箱的可写集合按合同 Units 一节逐项固定，
  合同写明运行期间的请求不会补触发、三个环境变量的范围，以及 `status/` 只是提示。
- 依赖：根 `go.mod` 新增直接依赖 `github.com/coreos/go-systemd/v22` 与 `github.com/godbus/dbus/v5`，`MODULE.bazel` 的
  `use_repo` 同步；不新增 Python 依赖。
- 单元模板 `host-agent/units/`：`.path`、oneshot 服务与开机恢复 oneshot。
- 文档：`tools/vps-bootstrap/README.md` 的 "Host converge agent"（尚未安装）一节与检查一节；系列 handoff 把 PR 3 标为
  进行中。临时的 `PLAN.md` 已删除。

## 合并时交出去的

1. 分支 `CI gate` 通过（含 Bazel 的 `//tools/vps-bootstrap/host-agent:check`、审计、可见性与 Go lint）；分支上的 Clean VPS drill 第一次在读输入时失败（`DRILL_INPUT_OR_HOST_INVALID`，0.1 s，与本分支的改动无关），重跑通过。
2. 合入前最后一个提交把本文件移到这里，并把系列 handoff 的 PR 3 改为已合入。
3. 交给 PR 4（收敛 v2）：收敛按合同接受 `--lock-fd 3`、`--echo-fd 4`、`--intent`、`--arm`，打印最终结果行，并在收敛标记里
   写 `epoch`、`sequence`（可选 `source_sha`），arm 重建状态时才能据此定下限。经 agent 运行的收敛只写单元沙箱列出的路径，
   从不打开守护进程的发布账本；需要别的路径时同一 PR 改单元模板与 `units_test.go` 的 `sandboxWriteSet`。

## 合并顺序

升级桥（PR 1）与准入策略（PR 2）已合入；本分支已重建在 main 上，不依赖其他未合入的分支。

## 实测证据

- 本机（macOS，Go 1.27），包目录下：`gofmt -l .` 为空；`go vet .` 与 `GOOS=linux go vet .` 干净；
  `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build` 通过；`go test ./...` 通过（约 11 秒，只跳过两个设备文件用例）；
  端到端测试连跑 8 次通过，`-race` 下通过；仓库根 `goclean -mode=all` 对本包通过。
- fuzz 各 20 秒：`FuzzParseIntent`、`FuzzParseJWT`、`FuzzParsePolicy`、`FuzzParseJWKS`、`FuzzReadTar` 均无失败。
- 端到端测试抓得到回归：去掉修复 arm 对 `rollback_tried` 的重置、或去掉第 15 步的 connector 回退，相应测试失败。
- 评审修正的测试抓得到原问题：把 run、converge、recover、deps、fallback 换回修正前的版本（`go test -overlay`），
  `run_edge_test.go` 的 5 个测试、`converge-results.json` 的 7 个新用例与两个 auto-restart 回退用例失败；换回修正前的
  arm.go，7 个新 arm 用例与 `TestE2EArmRebuild` 失败；`settle` 照旧清待处理运行时 `TestE2EArm` 失败。
- BUILD 的 `_FIXTURES` 与 fixtures 目录逐项一致，`go_library`/`go_test` 的源文件与目录一致。
- 没有跑 Bazel（本机磁盘紧张）：BUILD 按已有写法手写，留给分支 CI 核对。

## 上线后检查

无：本分支不改变任何主机。系列 PR 4 起由各自的 handoff 写验收。

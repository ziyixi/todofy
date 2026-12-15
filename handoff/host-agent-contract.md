Branch: claude/project-thread-299qaa-host-agent
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

# 合同 host-converge-v1 与 Go 主机 agent（系列 PR 3）

本分支从升级桥分支（PR 1）切出，是 `handoff/host-converge-github.md` 里的 PR 3。只加合同、agent 代码与单元模板：没有
bundle 带上 agent，没有谁安装它的单元，也没有工作流签发意图，所以合入后任何主机都不变。

## 已完成

- 合同 `contracts/host-converge-v1`：意图的规范字节与 audience、请求目录里三个文件的读取规则、令牌的核对顺序（只认
  RS256，`kid` 从在线 JWKS 查，不查 `exp`/`nbf`，`iat` 最多超前 300 秒）、`production` 与 `drill` 两种在结构上互斥的信任
  策略、bundle tar 的规则与目标 T、`(epoch, sequence)` 的下限与 `seen`、运行的 15 步与中断恢复、收敛 v2 的接口
  （`--lock-fd 3`、`--echo-fd 4` 的变更后确认）、闭合的错误码表与各类的效果、重放、按 T 的预算、重试计数、arm 的矩阵、
  三个单元与 `verify`/`selftest`。已登记进 `contracts/README.md` 与 `contracts/BUILD.bazel` 的审计。
- fixtures：全部合成值；仅供测试的 RSA 密钥（JWK）与它的 JWKS；令牌用例保存头和载荷的原始字节，签好的令牌由
  `tokengen_test.go` 写入并核对（PKCS #1 v1.5 签名确定，重写结果不变）。
- Go 骨架 `tools/vps-bootstrap/host-agent`：类型、每个注入依赖的接口、每个函数的签名与说明，函数体是 TODO；能编译，
  `go vet` 干净，`goclean` 的格式与体量检查通过。已有的测试读合同 fixtures：根与守护进程的文件经 agent 的类型往返逐字节
  不变、错误码表与 `codes.json` 一致、令牌 fixture 与测试密钥一致、环境变量的上下界。其余测试是占位（`t.Skip`），由各工作
  包换成真测试。
- 依赖：根 `go.mod` 新增直接依赖 `github.com/coreos/go-systemd/v22` 与 `github.com/godbus/dbus/v5`（arm 经 systemd 私有
  socket 的 D-Bus），`MODULE.bazel` 的 `use_repo` 同步；go_deps 扩展是可复现的，锁文件不变。
- 单元模板 `host-agent/units/`：`.path`、oneshot 服务（`StartLimitIntervalSec=0`、`TimeoutStartSec=1800`、
  `KillMode=mixed`、`TimeoutStopSec=900`、固定 `PATH`、沙箱）与开机恢复 oneshot（`ConditionPathExists=` STATE，
  `After=k3s.service`）。
- 文档：`tools/vps-bootstrap/README.md` 加了 "Host converge agent"（尚未安装）一节；系列 handoff 把 PR 3 标为进行中。

## 待完成

本分支根目录的 `PLAN.md`（临时，集成时删除）把剩下的实现分成四个互不重叠的工作包，每个都写明文件与要通过的测试：

1. WP1：意图、令牌、JWKS、信任策略的核对，`verify` 子命令与 fuzz 测试。
2. WP2：请求文件的安全读取、暂存与 tar 解包、重放、下限与预算、状态写入。
3. WP3：运行编排、收敛子进程、信号转发、echo、本地 connector 回退与 lockout。
4. WP4：arm、selftest、D-Bus 与单元模板的测试。

四个包合入本分支后：删除 `PLAN.md`，跑一遍 `go test ./...`、`go vet`、`gofmt` 与 `goclean`，补全本文件的证据，再按
仓库流程开 PR、过 `CI gate`，合入前把本文件移到 `docs/history/handoff/`，并把系列 handoff 的 PR 3 改为已合入。

## 合并顺序

在升级桥（PR 1）合入 main 之后合入；本分支随它 rebase。不依赖 PR 2。

## 实测证据

- 本机（macOS，Go 1.27）：包目录下 `go build ./...`、`go vet .`、`go test ./...` 通过；交叉编译 linux/amd64 静态二进制
  通过；`go run ./tools/bazel/go/goclean -mode=all` 对本包通过。
- 状态、arm 报告与拒绝的 fixture 用 JSON Schema 2020-12 校验器对三份 schema 校验通过。
- 没有跑 Bazel（本机磁盘紧张）：BUILD 按 `connector-upgrade` 的写法手写，留给分支 CI 核对。

## 上线后检查

无：本分支不改变任何主机。系列 PR 4 起由各自的 handoff 写验收。

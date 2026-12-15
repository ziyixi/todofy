# HPKE 收件人私钥不落盘，凭据导出必须带指纹

Branch: claude/project-thread-299qaa
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: infra

## 已完成

- `tools/hpke-tool` 新增两种用法，私钥全程只走管道：
  - `keygen --priv -`：私钥 PEM 只写到 stdout，stderr 只有一行 `fingerprint=<hex>`。stdout 是终端或其他字符设备
    （包括 `/dev/null`）时，在生成任何东西之前就以非零状态拒绝。与 `--pub` 同用时拒绝。
  - `public --priv <file|->`：从文件或 stdin 读私钥 PEM（前后空白可容忍），stdout 写对应的公钥 PEM，stderr 写同格式的
    指纹行。输出和错误信息里都不含私钥（读不出时只报 `invalid private key`）。
  - 不变：`fingerprint --pub <file|->` 在 stdout 打印 `<hex>`；`decrypt --priv <file>`（`--priv /dev/stdin` 照旧可用）；
    `encrypt`；文件模式 `keygen --pub FILE --priv FILE` 的行为与输出（指纹行在 stdout）。文件模式另外拒绝 `--pub -`，
    以前它会在当前目录建一个名叫 `-` 的文件。
  - `run()` 增加 stderr 参数。新测试文件 `stdio_test.go` 已登记进 `tools/hpke-tool/BUILD.bazel`（规则 LINT-COVERAGE）。
  - README 改为命令表；凡是读、存或轮换金库里那把私钥的命令都只在私有 runbook 里。
- Infra apply：`export_handoff` 必须同时带 `export_recipient_sha256`。工作流把开关本身也作为 `INFRA_EXPORT_HANDOFF`
  传给脚本，所以只要请求了导出（开关为真，或环境里有收件人公钥），`platform_export.recipient_problem` 就给出固定码，
  `infra_state.py apply` 在备份、计划和读取任何东西之前拒绝：
  - 没给指纹：`PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED`；
  - `production` 环境变量 `VPS_BOOTSTRAP_CERT` 为空（全新重建不设它，由 owner 设）：新码
    `PLATFORM_EXPORT_RECIPIENT_MISSING`。以前这种 dispatch 会照常 apply、跳过所有导出和上传，运行显示成功；
  - 指纹不符：仍是 `PLATFORM_EXPORT_RECIPIENT_MISMATCH`。
- `encrypted_export` 现在报出具体的码，不再一律写 MISMATCH。工作流输入说明、`test_infra_workflow.py` 的 env 与
  inputs 计数和 `infra/README.md` 同步更新。
- 导出的所有触发方式：只有 owner 手动 dispatch Infra apply。`tools/cloud-bootstrap --mode fresh`/`adopt` 直接读
  OpenTofu 输出，不走导出；`docs/rebuild.md`、`docs/rebuild-verification.md` 都不 dispatch 导出。所以 0→1 重建路径
  不受这次改动影响。
- 用词更正：`VPS_BOOTSTRAP_CERT` 是 `production` 环境变量，不是仓库变量。写错成仓库变量的是两处：
  `2026-12-14-hpke-handoff` 归档（附更正注记）和 `handoff/hpke-recipient-rotation.md`（见下一条）。另外
  `test_wrangler_configs.py` 白名单注释原先把它写成 owner 的 CMS 收件证书，现改为 `production` 环境变量里的 HPKE
  收件人公钥；`infra/README.md` 原先没写它在哪，现写明是 `production` 环境变量。
- `handoff/hpke-recipient-rotation.md` 缩成一个 owner 检查指针，删掉了凭据保管步骤（金库条目、临时私钥路径、删除步骤）。

## 实测证据

本机 macOS，Go 1.27.5，Python 3.14.7（仓库钉的是 3.14.11，本机没有）：

- `go test ./tools/hpke-tool/...` 通过，共 10 个测试。测试用 re-exec 驱动真实命令：`keygen --priv -` 经管道交给
  `public --priv -`，再 `encrypt`，最后 `decrypt --priv /dev/stdin` 往返成功；stdout 是 `/dev/null` 字符设备时，
  命令以状态 1 拒绝。`go vet`、gofmt 和 goclean 的 format/size 检查都是零问题。
- 本机伪终端（`script`）下 `keygen --priv -` 退出 1，只打印拒绝信息；接到管道时私钥直接进入下一个进程。
- infra 测试（`HPKE_TOOL_BIN` 指向本机 `go build` 出的 hpke-tool）：`test_platform_export`（13 个，含“没有指纹就拒绝”
  “开关为真而收件人为空就拒绝”和“私钥只走管道的导出往返”）和 `test_infra_state`（88 个，含 apply 在读取前分别以
  `PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED`、`PLATFORM_EXPORT_RECIPIENT_MISSING` 拒绝）通过；`infra/tests`
  全部 128 个通过。
- `.github/scripts` 下的 `test_infra_workflow.py`、`test_wrangler_configs.py`、`test_workflow_lint.py`（actionlint、
  ShellCheck、zizmor）、`test_go_lint.py`（带 `GO_CHECK`）、`test_python_lint.py`（ruff 0.17.7，计数 53，等于台账）
  通过；`test_python_types.py`（mypy 2.4.1）报 0 个发现。
- `tools/handoff` 里跑了 `test_handoff_check`、`test_handoff_reap`、`test_merged` 三个模块，共 49 个测试，通过；
  `handoff_check.py --repo .` 零问题。`test_private_name_contract` 要读 Bazel 生成的 `private_name_cases` 模块，
  本机没跑，由分支 CI 覆盖。私有仓库的 `handoff_privacy.py` 对本分支报 0 个发现。
- 没跑 Bazel，由分支 CI 覆盖（`//tools/hpke-tool:check`、`//infra:check`、`audit_test`）。

## 上线后检查

- 合并不发布任何 Worker、镜像或基础设施。Infra apply 只在 owner dispatch 时运行。
- 收件人密钥轮换由 owner 按私有 runbook 完成，见 `handoff/hpke-recipient-rotation.md`。在那之前，每次带 `export_handoff`
  的 dispatch 都会被拒绝（没给指纹、变量为空，或指纹对不上）。

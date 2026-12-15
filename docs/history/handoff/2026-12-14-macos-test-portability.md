# 让恢复演练与仓库审计测试在 macOS 上也通过

Branch: claude/project-thread-299qaa-macos-tests
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: ci, vps-bootstrap

## 已完成

- `.github/workflows/private-check.yml`：单跑与分片两个私有测试步骤的 `attempt_logs` 里，`find -regex` 的模式从
  `attempt_[0-9]+\.log` 改成基本正则 `attempt_[0-9][0-9]*\.log`。macOS 的 BSD find 把 `-regex` 当基本正则读，
  不认 `+`，于是一个也找不到；GNU find 两种都认。分片步骤 `list_sha256=` 的摘要改由 `python3` 的 hashlib 算（同一步骤
  本来就要用 python3），输出仍是 12 位十六进制。原因是 macOS 的 `sha256sum` 在 `/sbin`，而 Bazel 的
  `--incompatible_strict_action_env` 只给测试 `/bin:/usr/bin:/usr/local/bin`。
- 没有改：任何 `timeout` 调用；钉住摘要的 Target Determinator 下载校验（`ci.yml` 与 `private-check.yml` 的 plan
  job）；`.github/actions/setup-bazel/action.yml`。这三处的 `sha256sum --check --status` 由各自的等值测试锁住，
  它们的测试在 macOS 上自带替身。也没有新增包装脚本。
- `tools/vps-bootstrap/drill/fake_router.py`：EC 密钥加 `-pkeyopt ec_param_enc:named_curve`，三个 openssl 调用都用
  `-sha256`。Bazel 的 PATH 里 macOS 的 `openssl` 是 LibreSSL：它默认写显式曲线参数（Python 的 ssl 报
  "explicit ECC parameters"），`x509 -req` 默认用 SHA-1 签名（Python 3.14 拒绝）。
- `.github/scripts/test_bazel_ci.py` 新增静态断言 `test_private_steps_use_only_shell_tools_a_mac_has_too`。它检查
  `private-check.yml`：每个 `find -regex` 都是可移植的基本正则，不含 `+ ? | {`，也不用 `find -E`（GNU find 没有）
  或 `-regextype`（BSD find 没有）；`sha256sum` 只出现在 plan job「Install fixed Target Determinator」那一行钉住
  摘要的校验里。CI 只在 Linux 上跑 audit_test，靠这条断言在 Linux 上也能拦下这类回退。
- 登记进 `tools/rules/rules.toml` 的 WORKFLOW 规则：check 加上 `test_bazel_ci.py`，补写 rule 与 fix；断言的失败
  信息与 docstring 写明 `rule WORKFLOW`。`AGENTS.md` 的 WORKFLOW 条补一句原因。

## 实测证据

本机 macOS（Apple Silicon，Bazel 9.3.3，`/usr/bin/openssl` 为 LibreSSL 3.3.6）：

- 改前（评审实跑）：`bazel test //tools/vps-bootstrap/drill/tests:test_drill //.github/scripts:audit_test` 退出码 3。
  test_drill 1 个错误（explicit ECC parameters）；audit_test 分片 1 有 3 个失败（`list_sha256=` 为空），分片 3 有
  4 个失败（attempts.log 里没有 `==> `）。
- 改前直接跑（`PATH=/bin:/usr/bin:/usr/local/bin`，Python 3.14）：上述 3 个测试的 7 个子用例失败，新断言也失败。
- 改后直接跑同一 PATH 下的整个 `test_bazel_ci.py`：61 个测试全部通过。
- 把五种回退逐一写回工作流（`[0-9]+`、裸 `sha256sum`、`find -E`、`-regextype`、双引号模式），新断言都失败。
- 改后：同一条 `bazel test` 退出码 0，两个目标都是 PASSED。test_drill 7 个测试通过；audit_test 四个分片分别跑
  201、199、195（2 个跳过）、200 个测试，全部通过。审计里的 Ruff、mypy、actionlint、ShellCheck、zizmor 与
  `test_rules_registry.py` 也都包含在内。
- 直接跑：`test_rules_registry.py` 7 个、`docs_audit.py` 16 个、`tools/handoff` 的 `test_handoff_check.py`、
  `test_handoff_reap.py` 与 `test_merged.py` 共 49 个都通过，`handoff_check.py --repo .` 0 个错误。

## 上线后检查

- 合并不发布任何 Worker、镜像、清单或基础设施，也没有动共享 Worker 发布配方。
- 下一次分片的私有检查（pin 选中超过 30 个私有测试）里，每个分片照旧打印
  `PRIVATE_SHARD <i>/<n> targets=<count> list_sha256=<12 hex>`。本分支把这一条加进了
  `handoff/private-check-log-acceptance.md` 的第 4 条，不另建 follow-up。

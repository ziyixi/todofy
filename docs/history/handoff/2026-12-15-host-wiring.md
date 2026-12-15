# 工作流接线：收敛 job、私有通道与只读的对账（系列 PR 7）

Branch: host-converge-wiring
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: platform, vps

系列 `handoff/host-converge-github.md` 的 PR 7。GitHub 操作 VPS：无须在 VPS 上手动运行任何步骤。

## 已完成

- CI：去掉打包、上传、`vps-bundle-publish` 与 `intent` 的 `continue-on-error`，失败即失败；只读 `verify` 仍仅告警。
  `intent` 将规范意图与令牌上传为产物 `vps-host-intent-<sha>`（保留 30 天），`verify` 与 Deploy 均从产物读取（避免 GitHub 将令牌视作敏感输出丢弃）。
- `tools/deploy-state/host_input.py` 与 `tools/deploy-state/tests/test_host_input.py`：按发布的平台提交查找并再次校验 CI 签发的意图产物、令牌 audience 及带 `gh attestation verify` 证明的 bundle 镜像。
- `tools/vps-release/host_converge.py` 与 `tools/vps-release/tests/test_host_converge.py`：实现 `SetHostIntent`、`StartHostConverge`、每 10 s 轮询 `view=host`、按 `agent_request_id` 对照 root 与退避重试；只打印 notice/warning，从不失败。
- `.github/workflows/deploy.yml` 新增 `VPS host converge` job（`vps-production` 并发组，位于三个 VPS 发布 job 之后、`continue-on-error: true`）；新增手动派发工作流 `.github/workflows/vps-host-converge.yml`（仅重发守护进程已存意图，不签发新令牌）；同步登记 `config/github-workflows.toml` 与 `tools/bazel/ci/metrics.py`。
- `.github/scripts/private_lane.py`、`private-admin.yml`、`private-ops.yml`、`tools/vps-release/{deploy,reconcile}.py`：实现主机收敛与私有发布锁双向互斥（有界等待与 `PRIVATE_HOST_CONVERGE_ACTIVE` 拒绝）及对账只读报告主机状态。
- 补齐 `docs/ci-cd.md`、`platform/src/personal_cloud/deployment/README.md`、`tools/vps-bootstrap/README.md` 文档，并修复 `test_host_input.py` 与 `reconcile.py` 的 3 处 mypy 类型问题。

## 实测证据

- `bazel test //tools/deploy-state/... //tools/vps-release/... //tools/vps-bootstrap/host-bundle/... //tools/bazel/ci:metrics_test //handoff:check //.github/scripts:docs_test //.github/scripts:audit_test` 全绿（4/4 shards 含 ruff、mypy、actionlint、shellcheck、zizmor、workflow 测试全部通过）。
- `handoff_check.py`、`handoff_privacy.py`、`check_paths.py` 零告警通过。

## 上线后验收

见 `handoff/host-wiring-acceptance.md`（下一次 `main` 平台发布里 `VPS bundle publish`、`intent`、`verify` 与 Deploy 的 `VPS host converge` 打印 `HOST_UNARMED`）。

# 主机收敛报告：observer、Fleet 与 Home（系列 PR 8）

Branch: host-converge-reporting
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: platform, vps, fleet

系列 `handoff/host-converge-github.md` 的 PR 8。GitHub 操作 VPS：无须在 VPS 上手动运行任何步骤。

## 已完成

- `proto/fleet/telemetry/v1/host_report.proto`：新增 `HostReport.host_converge`（`HostConvergeObservation`、`HostArmStatus`、`HostArmRefusal`、`HostArmRefusalItem`，直接复用 `platform.runtime.v1.HostAgentStatus`，不含 `root_nonce`）；重新生成 `fleet-report-v1.schema.json`，无破坏性变更；新增合成样本 `contracts/fleet-report-v1/fixtures/host_converge.json` 并更新 `contracts/fleet-report-v1/README.md`。
- observer：`platform/k3s/newsletter/observer.yaml` 将 `/var/lib/personal-cloud/host-converge` 整目录只读挂载至 `/host-converge`（`DirectoryOrCreate`，仅主容器，已在准入策略白名单内）；新增 `platform/src/personal_cloud/observer/host_converge.py` 经 `host_files`/`host_protocol` 只读解析 `status/{protocol,status.json,arm.json,arm-refusal.json}`（防符号链接与超长，从不暴露 `root_nonce`），接入 `collector.py`，补充边界测试与契约样本测试。
- Fleet Worker & Web：新增 `fleet/worker/src/host-converge.ts`，映射 5 个信号（`host_converge_locked` critical、`host_converge_failed`/`host_converge_blocked`（`retry_streak >= 3`）/`host_arm_refused` warning、`host_converge_in_progress` info）与计数（`host_converge_armed`、`host_converge_sequence`、`host_converge_retry_streak`），未启用且无拒绝时不告警；在 `fleet/app.toml` 与 Home `registry.ts` 登记新信号；新增 `fleet/web/src/HostConvergeView.tsx` 展示宿主组件 pin 状态与收敛代理详情，更新 `ui_check.json` 与单元测试。
- Home 策略（私有侧配套改动）：登记新信号并补充对应规则。

## 实测证据

- `//proto/...` 全绿（52/52），`//proto:breaking -- origin/main` 无破坏性变更。
- `//platform/tests/observer/...`、`//platform/tests/bootstrap/...`、`//platform/checks/...`、`//fleet:check`、`//fleet/web:ui_check`、`//tools/service-catalog/...`、`//.github/scripts:audit_test`、`@private//ops:check` 全绿。
- `handoff_check.py`、`handoff_privacy.py`、`check_paths.py`、`check_inventory.py` 全部通过。

## 上线后验收

见 `handoff/host-converge-reporting-acceptance.md`（下一次 `main` 平台与 Fleet 发布完成后，Fleet 观测到 `host_converge.armed = false` 且无误告警）。

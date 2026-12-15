# 主机 A/B 安全修正：observer AppArmor 放行槽位单元，恢复不再启动单一 connector 单元

Branch: claude/project-thread-299qaa-host-ab-guard
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: platform, vps

## 已完成

1. **observer 的 AppArmor profile。** `platform/apparmor/personal-cloud-systemd-observer-v1` 原来只对单一的
   `cloudflared-platform.service` 放行 `org.freedesktop.DBus.Properties.Get`，而 observer 的
   `platform/src/personal_cloud/observer/systemd.py` 先探测槽位模板 `cloudflared-platform@.service` 的 `a`、`b` 两个实例。在 A/B 主机上
   读槽位单元的 LoadState 会被 AppArmor 拒绝，`cloudflared_platform` 报 unknown，Fleet 先 warning、十分钟后 critical。
   现在多放行两个槽位单元的对象路径（`cloudflared_2dplatform_40a_2eservice`、`_40b_`），保留单一单元的路径，其余不变。
   `tools/vps-bootstrap/observer_policy.py` 的 `PROFILE_SHA256` 换成新版本，旧版本记进 `SUPERSEDED_SHA256`。
2. **已安装主机怎样拿到新 profile。** 之前 profile 一变，已安装主机上的恢复就走不通：`observer_policy.install` 见到
   目标文件与新版本不同，以 `FOREIGN_OBSERVER_POLICY` 停下（原安装 bundle 若带 profile，`recover.py` 更早以
   `RECOVERY_HOST_CONFIGURATION_REVIEW_REQUIRED` 停下）。现在两处都接受 `SUPERSEDED_SHA256` 里的旧版本，替换后用
   `apparmor_parser --replace` 载入；不认识的文件照旧拒绝，也不会换回旧版本。
3. **`recover.py` 认识 A/B 主机。** 判据与其余代码相同：connector 目录里的 `active-slot` 标记（`cluster.py` 写、
   `connector_upgrade.py` 切换、observer 读取，常量取自 `connector_upgrade.py`）。标记无效或是符号链接时，在任何主机改动
   之前以 `RECOVERY_CONNECTOR_SLOT_INVALID`（或 `HOST_SYMLINK_REFUSED`）停下。
   - A/B 主机：不写、不启用、不启动单一单元；启用并重启活动槽位，`enable --now` 升级 `.path`，槽位起来之后若
     `/etc/systemd/system/cloudflared-platform.service` 存在就 `disable --now` 它。
   - A/B 之前的主机：与原来完全相同（重写并 enable、restart 单一单元）。
4. **全新安装不再写单一单元。** `cluster.services` 只写槽位模板、`.path` 和升级 oneshot；bundle 里仍保留单一单元的模板，
   供 A/B 之前主机的恢复使用。Clean VPS drill 新增检查：安装后没有 `cloudflared-platform.service` 文件、它也不在运行。
5. **测试。** `platform/tests/observer/test_systemd.py` 新增一项：profile 里 `Properties.Get` 的对象正好是 observer 会探测的
   所有单元（按 systemd 的转义规则推出），以后新增探测单元而不放行就会失败；BUILD 给它加了 profile 作数据。
   `tests/test_observer_policy.py`、`test_recover.py`、`test_node_address.py`、`test_bootstrap.py` 覆盖两种主机、旧
   profile 的替换与拒绝、以及全新安装只写槽位单元。
6. **follow-up。** 新建 `handoff/vps-host-ab-converge.md`：生产主机仍是 A/B 之前的形态，要在 converge 改动合入后由 owner
   跑一次；在那之前不得批准 Renovate 的 "VPS host binaries" 组。`docs/dependency-upgrades.md` 那一行加了同样的暂停。
7. **文档。** `platform/apparmor/README.md`、`platform/systemd/README.md`、`tools/vps-bootstrap/README.md`（新节
   `connector-on-recovery`）、`tools/vps-bootstrap/drill/README.md`、`docs/rebuild.md`。

## profile 怎样到达主机

- 全新安装：`install.py` 调 `observer_policy.install`，写入并载入当前版本。
- 已安装主机：只经 owner 运行的 `recover.py`（或单独的 `observer_policy.py`），用带新 profile 的 bundle。发布、
  reconcile 和 deploy 都不改主机的 AppArmor。恢复只接受当前已接受发布的 bundle，所以要等合并后第一次平台发布的 bundle。
- 生产主机在 owner 跑恢复或 converge 之前保留旧 profile。它是 A/B 之前的形态，旧 profile 放行的单一单元路径已经够用，
  所以现在没有观测缺口；需要新 profile 的只有 A/B 主机（目前只有 Clean VPS drill 的一次性 runner）。

## 实测证据

本地（macOS，未用 Bazel；Python 3.14.7、uv 0.13.14 的 `ci` 依赖组，proto 生成模块取自另一份已生成的检出）：

- `tools/vps-bootstrap/tests/`：`test_observer_policy` 9 项、`test_recover` 10 项、`test_node_address` 23 项、
  `test_bootstrap` 33 项、`test_binaries` 13 项、`test_connector_upgrade` 3 项、`test_repair` 23 项、`test_reader` 12 项，
  全部通过。
- `platform/tests/observer/`：`test_systemd`、`test_host_components`、`test_systemd_snapshot` 共 27 项通过；新增的 profile
  对照用旧 profile 会失败（旧 profile 只有 4 个对象，探测单元有 6 个）。
- `ruff format`、`ruff check`（0.17.7）无改动、无问题；`.github/scripts/test_python_lint.py`、`test_python_types.py` 通过。
- 没在本地跑：`//platform:apparmor_test`（只有 Ubuntu runner 有 `apparmor_parser`）、Clean VPS drill（分支推送时由 CI
  跑，会真实载入新 profile 并检查没有单一单元）、全部 Bazel 目标。这些由分支 `CI gate` 和 Clean VPS drill 覆盖。

## 上线后检查

- 合并本身不发布 Worker、镜像或清单；main 的 `CI gate` 与 Clean VPS drill 为绿即可。
- 生产主机的验收在 `handoff/vps-host-ab-converge.md`，不在这里。

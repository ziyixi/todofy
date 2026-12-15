# 平台命名空间的工作负载准入策略

Branch: claude/project-thread-299qaa-admission-policy
Status: in-progress
Updated: 2026-12-15

## 已完成（本分支，只本地提交）

- `platform/k3s/admission/`：一条 ValidatingAdmissionPolicy 与其 binding（`failurePolicy: Fail`，`Deny`），按
  `kubernetes.io/metadata.name` 选中平台命名空间，给 Pod（含 `pods/ephemeralcontainers`）和六种工作负载的 Pod 模板定
  最小权限基线；规则、白名单与编码见该目录的 README。
- 合规补丁：平台命名空间的每个 Pod 模板与 `repair.py` 的维护 Job 加 `supplementalGroupsPolicy: Strict`，行为不变
  （镜像的 group 文件不给 uid 10001 加组）。
- 交付只到全新安装：bootstrap foundation 末尾带上策略与 binding，`prepare.py` 把 binding 的命名空间选择器改写成配置的
  命名空间（选择器多出别的标签即拒绝，`ADMISSION_BINDING_INVALID`）；`install.py` 先应用 foundation，再跑恢复 Job。
- 静态检查：`platform/checks/admission.py`（逐条镜像 CEL 的 Python 判定，白名单从策略读取）、`admission_cases.py`
  （每条规则至少一个被拒用例）、`platform/tests/admission_policy`（本提交全部工作负载、恢复 Job、修复 Job 均放行，
  白名单无多余项）。
- 历史检查：`//platform/checks:admission_history` 用本提交的策略判定比较基点的工作负载；CI Changes 作业在
  `reuse_scope != full` 时运行（分支未改 `platform/k3s`、`platform/checks` 时跳过，main 总跑）。
- 演练：clean-host drill 新增 admission 阶段；假 Storage 改走节点地址 443 端口的 HTTPS，CA 改由 foundation 里的
  ConfigMap 交付（不再用 hostNetwork 与 hostPath）；末行带各阶段秒数。

## 本地证据

- 一个只跑 API 的 K3s v1.37.1 容器上：策略无类型警告；补丁前 origin/main 的 11 个工作负载全部只因
  `ADMISSION_SUPPLEMENTAL_GROUPS_POLICY` 被拒，补丁后全部放行；`admission_cases` 的 55 个用例真实 CEL 与 Python 判定的
  首个编码逐一相同；root 临时容器被拒、合规临时容器放行；只改元数据的更新不判定，改 spec 或模板的更新判定。
- unittest：`platform/tests/admission_policy`、`tools/vps-bootstrap/tests`、`tools/vps-bootstrap/drill/tests`（路由测试
  需要 Bazel 生成的 proto，本地未跑）、`.github/scripts/test_bazel_ci.py`。

## 待完成

- 分支 CI：`//platform/tests/admission_policy:test_admission`、ruff、类型检查与 Changes 作业的历史检查。
- 分支上的 Clean VPS drill：admission 阶段一行（`cases_refused`、`cronjob_pods` 等）与全程 90 分钟内的阶段秒数。

## 后续 PR 要知道的

- 新的宿主路径或端口先放宽策略再用：连接器升级的请求目录（可写，`DirectoryOrCreate`）与状态目录（只读）在用到它们的
  PR 里加进 `hostPaths`；宿主收敛相关的挂载同理，并给每项加一个用例。
- 已安装主机的交付（发布路径自己的身份、宿主收敛）在后续 PR；本 PR 只改全新安装。
- 私有侧：私有仓库目前不在该命名空间放工作负载；后续由私有侧应用 admission 目录，并在 Deny 下检查它的运维操作。

## 合并顺序与上线后检查

合并前把本文件移到 `docs/history/handoff/<日期>-platform-admission-policy.md`。上线后无需对生产做动作：已安装主机要等
后续交付 PR。

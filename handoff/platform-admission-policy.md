# 平台命名空间的工作负载准入策略

Branch: claude/project-thread-299qaa-admission-policy
Status: in-progress
Updated: 2026-12-15

## 已完成（本分支，只本地提交）

- `platform/k3s/admission/`：一条 ValidatingAdmissionPolicy 与其 binding（`failurePolicy: Fail`，`Deny`），按
  `kubernetes.io/metadata.name` 选中平台命名空间，给 Pod（含 `pods/ephemeralcontainers`）和六种工作负载的 Pod 模板定
  最小权限基线；规则、白名单与编码见该目录的 README。AppArmor 只认运行时默认与白名单里的 Localhost profile
  （`appArmorProfiles`，目前只有 observer 的）；hostPath 挂载按（路径，类型）取它那一项的读写与附加条件。
- 合规补丁：平台命名空间的每个 Pod 模板与 `repair.py` 的维护 Job 加 `supplementalGroupsPolicy: Strict`，行为不变
  （镜像的 group 文件不给 uid 10001 加组）。
- 交付只到全新安装：bootstrap foundation 末尾带上策略与 binding，`prepare.py` 把 binding 的命名空间选择器改写成配置的
  命名空间（选择器多出别的标签即拒绝，`ADMISSION_BINDING_INVALID`）；`install.py` 先应用 foundation，再跑恢复 Job。
- 静态检查：`platform/checks/admission.py`（逐条镜像 CEL 的 Python 判定，白名单从策略读取）、`admission_cases.py`
  （每条规则至少一个被拒用例）、`platform/tests/admission_policy`（本提交全部工作负载、恢复 Job、修复 Job 均放行，
  白名单无多余项）。真实 CEL 只在演练里核对，演练不在 CI gate 里。
- 历史检查：`//platform/checks:admission_history` 用本提交的策略判定比较基点的工作负载；CI Changes 作业在
  `reuse_scope != full` 时运行（分支未改 `platform/k3s`、`platform/checks` 时跳过）。
- 演练：clean-host drill 新增 admission 阶段；假 Storage 改走节点地址 443 端口的 HTTPS，CA 改由 foundation 里的
  ConfigMap 交付（不再用 hostNetwork 与 hostPath）；演练副本里 observer 的上报地址改成保留的 `.invalid` 名字（该阶段会
  起一个 observer Job，上报不出本机）；末行带各阶段秒数。

## 本地证据

- 一个只跑 API 的 K3s v1.37.1 容器上（服务端 dry run）：策略无类型警告；补丁前 origin/main 的 11 个工作负载全部只因
  `ADMISSION_SUPPLEMENTAL_GROUPS_POLICY` 被拒，补丁后全部放行；本提交 `admission_cases` 的 61 个用例真实 CEL 与 Python
  判定的首个编码逐一相同；恢复 Job 与两种修复 Job 放行；服务账号的空名与旧字段，真实 API 与 Python 判定相同；root
  临时容器被拒、合规临时容器放行；只改元数据的更新不判定，改 spec 或模板的更新判定；[重建](../docs/rebuild.md)
  第 5 步重新应用策略与 binding 的命令对一个合成 bundle 两项均 `serverside-applied`。
- unittest：`platform/tests/admission_policy`、`tools/vps-bootstrap/tests`、`tools/vps-bootstrap/drill/tests`、
  `.github/scripts/test_bazel_ci.py`。

## 待完成（合并前提）

- 分支 CI：`//platform/tests/admission_policy:test_admission`、ruff、类型检查与 Changes 作业的历史检查。
- 分支上的 Clean VPS drill 全绿，且有 admission 阶段一行（`cases_refused`、`cronjob_pods` 等）与 90 分钟内的阶段秒数：
  这是唯一在真实 kubelet 上跑 `supplementalGroupsPolicy: Strict` 与 observer AppArmor profile 的检查，合规补丁随下一次
  VPS 发布就会到生产，所以它必须先绿再合并。
- 演练不起 Codex gateway、KV store（Deployment 与两个 CronJob）和 services tunnel 的 Pod，它们的模板只做服务端 dry
  run；它们在真实节点上第一次带 Strict 运行是在生产发布时，见下面的上线后检查。

## 后续 PR 要知道的

- 新的宿主路径、端口、claim 或 AppArmor profile 先放宽策略再用，并给每项加一个用例：连接器升级的请求目录（可写，
  `DirectoryOrCreate`）与状态目录（只读）在用到它们的 PR 里加进 `hostPaths`；平台运行时的两个挂载与 observer 的状态
  挂载同理。
- 交付窗口：已安装主机的交付（发布路径自己的身份、宿主收敛）在后续 PR；在那之前，策略只在全新安装时应用一次，之后
  不再更新。本 PR 合并后、交付 PR 合并前重建的主机会一直带着安装时那一提交的白名单，之后放宽策略的发布会被 API 拒绝
  （新模板的 `ADMISSION_HOST_PATHS` 等）。所以放宽策略的 PR 要么在交付 PR 之后合并，要么带一条 owner 步骤：发布之前，
  把新 bundle 的 `foundation.json` 里的策略与 binding 应用到这类主机（[重建](../docs/rebuild.md) 第 5 步已写明）。
  也可以把交付提前到第一次放宽之前。这个窗口只影响期间全新安装的主机。
- 私有侧：私有仓库目前不在该命名空间放工作负载；后续由私有侧应用 admission 目录，并在 Deny 下检查它的运维操作。

## 合并顺序与上线后检查

- 合并前把本文件移到 `docs/history/handoff/<日期>-platform-admission-policy.md`。
- 若升级桥的 PR 已先进 main：rebase 后本分支的工作负载测试、白名单相等测试与历史检查会因它的新挂载失败；合并前把它的
  请求目录（`DirectoryOrCreate`，可写）与状态目录（`DirectoryOrCreate`，只读）加进 `hostPaths`，各加一个用例。否则由
  那个 PR 自己加。
- 上线后（策略本身随后续交付 PR 到已安装主机，合规补丁则随下一次 VPS 发布到生产）：
  - 下一次 platform 与 Newsletter 的 VPS 发布到 ready，每个 Deployment 都换成了新 Pod 且在运行；
  - 之后的 `platform-observer` 与 `platform-backup` 各成功跑一次（Fleet 有新鲜观测，备份有新的完整一份）；
  - 节点报告 `status.features.supplementalGroupsPolicy: true`；
  - 启用 KV store 时，`kv-store` 与它的两个 CronJob 同样起得来。

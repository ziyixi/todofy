# 平台命名空间的工作负载准入策略

Branch: claude/project-thread-299qaa-admission-policy
Status: in-progress
Updated: 2026-12-15

GitHub 操作 VPS：本文件没有一步要谁在 VPS 上运行什么或在 VPS 会话里查看什么，结果只从 GitHub 与 Fleet 读。

## 已完成（本分支，只本地提交）

- `platform/k3s/admission/`：一条 ValidatingAdmissionPolicy 与其 binding（`failurePolicy: Fail`，`Deny`），按
  `kubernetes.io/metadata.name` 选中平台命名空间，给 Pod（含 `pods/ephemeralcontainers`）和六种工作负载的 Pod 模板定
  最小权限基线；规则、白名单与编码见该目录的 README。AppArmor 只认运行时默认与白名单里的 Localhost profile
  （`appArmorProfiles`，目前只有 observer 的）；seccomp 只认 `RuntimeDefault` 与白名单里的 Localhost profile
  （`seccompProfiles`，目前为空，即不放行任何 Localhost seccomp），容器自己的 profile 整个取代 Pod 的；hostPath 挂载按
  （路径，类型）取它那一项的读写与附加条件。
- 升级桥的两个挂载（main 上的 `platform-runtime`）已在 `hostPaths`：请求目录（`DirectoryOrCreate`，可写）与状态目录
  （`DirectoryOrCreate`，只读），各有用例（可写的请求目录放行、可写的状态目录被拒、类型不对的请求目录被拒）。
- 合规补丁：平台命名空间的每个 Pod 模板与 `repair.py` 的维护 Job 加 `supplementalGroupsPolicy: Strict`，行为不变
  （镜像的 group 文件不给 uid 10001 加组）。
- 交付只到全新安装：bootstrap foundation 末尾带上策略与 binding，`prepare.py` 把 binding 的命名空间选择器改写成配置的
  命名空间（选择器多出别的标签即拒绝，`ADMISSION_BINDING_INVALID`）；`install.py` 先应用 foundation，再跑恢复 Job。
  [重建](../docs/rebuild.md) 与策略 README 的 Delivery 只写交付路径，没有主机上的步骤。
- 静态检查：`platform/checks/admission.py`（逐条镜像 CEL 的 Python 判定，白名单从策略读取）、`admission_cases.py`
  （每条规则至少一个被拒用例，共 67 个）、`platform/tests/admission_policy`（本提交全部工作负载、恢复 Job、修复 Job
  均放行；白名单与工作负载的用法逐项相等：无多余项，标为可写的宿主路径正是有工作负载可写挂载的那些，空的
  `seccompProfiles` 对应没有工作负载用 Localhost seccomp）。真实 CEL 只在演练里核对，演练不在 CI gate 里。
- 历史检查：`//platform/checks:admission_history` 用本提交的策略判定比较基点的工作负载；CI Changes 作业在
  `reuse_scope != full` 时运行（分支未改 `platform/k3s`、`platform/checks` 时跳过）。
- 演练：clean-host drill 新增 admission 阶段（第 4 步，README 与 `clean_host.py` 的编号一致，升级桥是第 7 步）；
  假 Storage 改走节点地址 443 端口的 HTTPS，CA 改由 foundation 里的 ConfigMap 交付（不再用 hostNetwork 与 hostPath）；
  演练副本里 observer 的上报地址改成保留的 `.invalid` 名字（该阶段会起一个 observer Job，上报不出本机）；末行带各阶段
  秒数。演练副本不改 `platform-runtime`，它带着升级桥的挂载照样放行。

## 本地证据

- 一个只跑 API 的 K3s v1.37.1 容器上（服务端 dry run，用后删除）：策略无类型警告；本提交 `admission_cases` 的 67 个用例
  （51 个被拒）真实 CEL 与 Python 判定的首个编码逐一相同；本提交 11 个工作负载（含带升级桥挂载的 `platform-runtime`）
  与它们模板的 Pod、演练副本 bundle 的 7 个工作负载与模板 Pod、恢复 Job、两种修复 Job 全部放行；合并 main 之前的策略
  （无升级桥挂载）对 `platform-runtime` 答 `ADMISSION_HOST_PATHS`；把 `seccompProfiles` 临时改成列出一个 profile 后，
  Pod 级与容器级的该 Localhost profile 放行、列出的 Pod 级 profile 下容器级另一个 Localhost profile 被拒，真实 CEL 与
  Python 判定相同且无类型警告；root 临时容器被拒、合规临时容器放行。
- 之前一轮（合并 main 之前）另核对过：补丁前 origin/main 的 11 个工作负载全部只因
  `ADMISSION_SUPPLEMENTAL_GROUPS_POLICY` 被拒、补丁后全部放行；服务账号的空名与旧字段，真实 API 与 Python 判定相同；
  只改元数据的更新不判定，改 spec 或模板的更新判定。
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

- 新的宿主路径、端口、claim、AppArmor 或 seccomp profile 先放宽策略再用，并给每项加一个用例。本系列给守护进程加的
  主机意图请求目录（可写）与收敛状态目录（只读）在挂载它们的那个 PR 里加进 `hostPaths`；要用 Localhost seccomp 时把它的
  profile 加进 `seccompProfiles`。
- 交付（PR 9，见 `handoff/host-converge-github.md`）：生产主机第一次由 Private administration 的 `host-arm` 拿到策略；
  此后私有发布的 Observer workload access job 在每次 VPS 发布之前，以发布用户身份把 `platform/k3s/admission` 与
  `observer-discovery` 一起应用；发布用户还没有这项授权时，该步打印 `ADMISSION_NOT_GRANTED` 并继续。
- 交付窗口：PR 9 之前，主机保留安装时的策略。本 PR 之前安装的生产主机没有策略；本 PR 合并后全新安装的主机带着安装时
  那一提交的白名单，之后放宽策略的发布在这类主机上会被 API 拒绝（新模板的 `ADMISSION_HOST_PATHS` 等）。所以若在窗口内
  重建了主机，先合入交付，再发布下一个放宽策略的变更；不加任何主机上的步骤。
- 私有侧：私有仓库目前不在该命名空间放工作负载；后续由私有侧应用 admission 目录，并在 Deny 下检查它的运维操作。

## 合并顺序与上线后检查

- 合并前把本文件移到 `docs/history/handoff/<日期>-platform-admission-policy.md`。
- 升级桥（PR #745）已在 main，本分支已合并 main 并放宽了它的两个挂载；之后再合并 main 时，若 main 又给平台命名空间加了
  宿主路径、端口或 claim，照同样办法先放宽并加用例。
- 上线后（合规补丁随下一次 VPS 发布到生产；策略本身随 PR 9 的交付到已安装主机），只看 GitHub 与 Fleet：
  - 下一次 platform 与 Newsletter 的 VPS 发布在 GitHub Actions 里到 ready（daemon 核对实际 digest，每个 Deployment 都
    换成了新 Pod 且在运行；带 Strict 的 Pod 在节点上起得来即说明节点支持它）；
  - 之后 Fleet 显示 `platform-observer` 的新鲜观测，`platform-observer` 与 `platform-backup` 两个 CronJob 在发布之后
    各有一次成功运行；
  - 启用 KV store 时，`kv-store` 的发布同样到 ready，Fleet 显示它的两个 CronJob 各成功运行一次。

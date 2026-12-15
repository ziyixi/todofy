# 平台命名空间的工作负载准入策略

Branch: claude/project-thread-299qaa-admission-policy
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

GitHub 操作 VPS：本文件没有一步要谁在 VPS 上运行什么或在 VPS 会话里查看什么，结果只从 GitHub 与 Fleet 读。

## 已完成（本分支，只本地提交）

- `platform/k3s/admission/`：ValidatingAdmissionPolicy 与 binding（`Fail`、`Deny`），按命名空间标签选中平台命名空间，
  管 Pod（含临时容器）与七种工作负载（含 ReplicationController）的模板；规则、白名单、编码与收紧的两步
  （`admission_cases.RETIRING`）见该目录 README。升级桥的两个挂载已放宽，各有用例。
- 合规补丁：平台命名空间的每个 Pod 模板与 `repair.py` 的维护 Job 加 `supplementalGroupsPolicy: Strict`。
- 交付只到全新安装：foundation 末尾带上策略与 binding（`prepare.py` 改写命名空间选择器）；`cluster.foundation` 先以
  `personal-cloud` 应用其余对象，再以发布身份的字段管理者 `personal-cloud-actions` 应用这两个对象，以后的交付不撞字段
  归属冲突。
- 检查：`platform/checks/admission.py`（逐条镜像 CEL）、`admission_cases.py`（77 个用例）、
  `platform/tests/admission_policy`、`//platform/checks:admission_history`（CI Changes 作业）。clean-host drill 第 4 步
  在真实节点上核对，最后以 `personal-cloud-actions` 服务端 dry run 应用一份改过的策略。

## 本地证据

- 只跑 API 的 K3s v1.37.1 容器（钉住的摘要，服务端 dry run，用后删除）：策略无类型警告；77 个用例（61 个被拒）真实 CEL
  与 Python 判定的首个编码逐一相同；本提交 11 个工作负载与模板 Pod、演练 bundle 的 7 个、恢复 Job、两种修复 Job 放行。
- 同一容器：带 observer profile 字段的 Pod 存下后没有 AppArmor 注解（拒绝注解不误拒 observer）；审查给的两种注解形状两边
  都答 `ADMISSION_APPARMOR`；各种探针与生命周期处理器（含 sidecar init 容器）写 `host` 都答 `ADMISSION_PROBE_HOST`，
  grpc、exec 与只带 `Host` 头的 httpGet 放行；`runtimeClassName: crun` 被拒；RC 只改标签不判定、模板改成 root 被拒；以
  `personal-cloud` 装上的策略让演练的交付检查答 `ADMISSION_DELIVERY_CONFLICT`，以 `personal-cloud-actions` 装上则通过。
- 之前几轮：补丁前 origin/main 的 11 个工作负载只因 `ADMISSION_SUPPLEMENTAL_GROUPS_POLICY` 被拒；合并 main 之前的策略
  对 `platform-runtime` 答 `ADMISSION_HOST_PATHS`；服务账号的空名与旧字段、只改元数据的更新，两边答案相同。
- 演练不起 Codex gateway、KV store 与 services tunnel 的 Pod（模板只做 dry run），它们第一次带 Strict 运行在生产发布时。
- unittest：`platform/tests/admission_policy`、`tools/vps-bootstrap/tests`、`tools/vps-bootstrap/drill/tests`、
  `.github/scripts/test_bazel_ci.py`。

## 合并前提（合并时已满足）

- 分支 CI：`test_admission`、ruff、类型检查与 Changes 作业的历史检查。
- 分支上的 Clean VPS drill 全绿（2026-12-15，提交 4c6418683，共 239 s）：admission 阶段 21 s，`ready_deployments 3`、
  `template_pods 11`、`cronjob_pods 2`、`repair_job admitted`、`cases_admitted 16`、`cases_refused 61`、
  `ephemeral refused`、`delivery applies`；升级桥一项照旧。
- 节点支持 Strict：生产节点的 K3s 是 `platform/versions.json` 的 pin（v1.37.1+k3s1，自 2026-10 未变；收敛之前 Renovate 的
  K3s 条目暂停，见 `handoff/vps-host-ab-converge.md`），即演练（`ADMISSION_NODE_WITHOUT_STRICT_GROUPS`）证明支持 Strict
  的版本。平台的 Deployment 都是 Recreate，节点不支持时合并后的第一次发布会停下 Newsletter 与发布 daemon，所以合并前
  核对 pin 仍是这一版；变了就先等宿主组件收敛。

## 后续 PR 要知道的

- 新的宿主路径、端口、claim 或 profile 先放宽策略再用并加用例；去掉用法先登记进 `RETIRING`。
- 交付（PR 9，见 `handoff/host-converge-github.md`）：已安装的主机先由 Private administration 的 `host-arm` 拿到策略，
  此后由 CI 的 Observer workload access 以发布身份与 `observer-discovery` 一起应用；还没有授权时打印
  `ADMISSION_NOT_GRANTED` 并继续。今天的 CI 还不是这样，PR 9 要：
  1. 把 `k3s/admission/` 的三个 YAML 加进 `//platform:release` 的 srcs，只改策略的变更才会选出发布；
  2. Observer workload access 在选中任何 VPS 发布时运行，并加进 `codex-gateway-deploy`、`kv-store-deploy` 的 needs
     （不成环），否则带放宽的模板可能先被旧策略拒绝；
  3. 私有侧放行 `platform/k3s/admission`，只给这两个具名对象的 get 与 patch，以 `personal-cloud-actions`、不带
     `--force-conflicts` 应用，binding 选择器按配置的命名空间渲染，并在 Deny 下检查 `k3s-restart`、`k3s-enable-kv-store`。
- 第一次交付的前提：本 PR 合并后同一 main 的定时 Personal cloud reconcile 已 clean。合并那次 CI 里 Codex gateway 与
  KV store 的发布不等平台发布（`vps-deploy` 经 `model-router-deploy` 等 `codex-gateway-deploy`，反过来等会成环），常由
  旧 daemon 渲染、缺 Strict；策略一到，它们的新 Pod 与 `k3s-restart` 都会被拒。
- 交付接入之前主机保留安装时的策略（之前安装的没有，之后安装的带安装时的白名单，之后的放宽会被 API 拒绝）：窗口内重建
  了主机就先合入交付，再发布下一个放宽。

## 合并顺序与上线后检查

- 合并前最后一个提交把本文件移到这里，并新建 `handoff/platform-admission-policy-acceptance.md`（`Branch: none`、`Status: follow-up`、`Area: platform, vps`、
  `Check: actions: personal-cloud-reconcile.yml since=<合并次日> branch=main event=schedule min=1`：定时 reconcile 比对
  VPS，有可修复的漂移就失败，到那时两个 CronJob 也已带 Strict 跑过），正文带上下面的检查，没有主机上的步骤。
- 之后再合并 main 时，若 main 又给平台命名空间加了宿主路径、端口或 claim，同样先放宽并加用例。
- 上线后只看 GitHub 与 Fleet：
  - 平台与 Newsletter 的 VPS 发布到 ready（daemon 只核对 Newsletter 与自己的 digest，不渲染 Codex gateway、KV store，
    也不核对 services tunnel、config-sync 的滚动，所以 ready 不说明每个 Deployment 都换了带 Strict 的 Pod）；
  - 同一 SHA 的 Personal cloud reconcile 的 VPS 比对 clean；报可修复漂移时从 GitHub dispatch 它的 `operation=repair`，
    再等一次 clean；
  - Fleet 显示 `newsletter`、`platform-runtime`、`codex-gateway`、`platform-services-tunnel`、`newsletter-config-sync`
    为 ready（节点拒绝的新 Pod 会让该行停在 starting 或 degraded），`platform-observer` 有新鲜观测，它与
    `platform-backup` 在发布后各成功运行一次；启用 KV store 时 `kv-store` 与它的两个 CronJob 同样。

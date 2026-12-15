# 守护进程 RPC：SetHostIntent、StartHostConverge 与 GetNodeStatus.host

Branch: claude/project-thread-299qaa-daemon-rpc
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

系列 `handoff/host-converge-github.md` 的 PR 6。设计与规则见
`platform/src/personal_cloud/deployment/README.md`「Host converge」和 `contracts/host-converge-v1/README.md`
「The daemon's side」。GitHub 操作 VPS：下面没有一步要谁在 VPS 上做什么。

## 已完成（本地提交，未推送）

- proto：`SetHostIntent`、`StartHostConverge`、`GetNodeStatus` 的可选 `view=host` 与 `NodeStatus.host`；五个新原因码；
  Schema 重新生成。buf lint/format/breaking、api-linter、profile_breaking 与 `gen_schema --check` 本地通过。
- 守护进程：`host_converge.py`（受理、排空、取 bundle、写请求、保持发布、两个期限、回显）、`host_store.py`（同一
  SQLite 的两张新表，`store.py` 不动）、`host_protocol.py`、`host_files.py`（连接器桥也改用它）、`bundle_fetch.py`；
  controller、router、status daemon 接线；`intent.toml` 新增 `[host_converge] enabled = true`。
- 挂载与准入：pod 只挂父目录 `/var/lib/personal-cloud/host-converge`（`DirectoryOrCreate`），读写一次、只读一次；
  准入白名单只加父目录；新增四个准入用例，`host-converge-child` 进 DRILL。
- 测试：`test_host_converge.py`（41 个）、transport、boundaries、proto、收敛的 kubelet 父目录三例、演练
  `daemon_host.py` 及其离线测试。演练加两个阶段：`daemon_host_unarmed`（重装后、收敛前）与 `daemon_host_armed`
  （host_agent 后，含一次守护进程重启）。

## 决定与理由

1. **只挂父目录。** kubelet 只在路径不存在时以 root 0755 建目录；父目录正好等于布局的那一项，收敛和 arm 都接受，
   子目录若由 kubelet 建会被收敛拒绝（`CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`）。写权限由子目录的属主与模式决定，
   与分别挂子目录相同。少见情形：收敛中途建父目录、pod 正好此时挂上、随后回滚删掉它，pod 拿着已脱离的目录，直到重启
   都报 unarmed。
2. **合同码是答复，不是错误。** `UNARMED`、`RELEASE_ACTIVE` 等写在 200 答复的 `HostConverge.code`；调用方错误、保持
   发布与开关用 RPC 错误；守护进程依赖失败是 `error_code: UNAVAILABLE`，意外失败 `INTERNAL`。拒绝不存储。
3. **host 视图按需。** 只有 `?view=host` 加 `host`，且要求发布 Bearer（同时算作回显所需的机器请求）；默认视图逐字节
   不变，Fleet 的报告不变。
4. **request_id。** 即 root 看到的请求 ID（AIP-155）：同 ID 同 etag 返回同一次尝试，另一 etag 为
   `HOST_CONVERGE_CONFLICT`。`intent_etag` 必填。
5. **SetHostIntent 整体替换。** 没有 update_mask（意图、令牌、镜像是一份声明）；较低 `(epoch, sequence)` 为
   `HOST_INTENT_STALE`，相同点可替换；令牌只入不出。
6. **期限。** 排空 60 s、取 bundle 300 s、`received` 120 s、终答 3000 s（从写入算）。总长 3480 s，落在收敛 job 60 分钟
   之内，所以排空比发布的 600 s 短。保持发布直到尝试结束且闸门重开，但不超过 `hold_until`。
7. **`received` 的判定。** 状态点名本请求，或不点名、与写入前读到的基线不同且 `updated` 不早于写入秒。先记 `sent`
   再 rename；重启后在 `sent` 阶段补完遗留的临时文件。
8. **停滞规则。** 生命迹象是 `status.json` 与 `arm.json` 的摘要；上一次以停滞码结束、意图相同、迹象未变，则再答该码。
9. **开关。** `enabled = true`：生产在 PR 9 arm 之前答 `UNARMED`。
10. **旧守护进程。** 新路由答 `NOT_FOUND`（不是 `UNIMPLEMENTED`），`view=host` 答 `INVALID_ARGUMENT`。PR 7 须把
    `NOT_FOUND`、`UNIMPLEMENTED` 与 `INVALID_ARGUMENT` 都读作 `HOST_INTENT_UNSUPPORTED`；这与原设计的说法不同。
11. **只有 Codex 网关或 KV 的发布**不影响 `INTENT_NOT_CURRENT`：只比 Newsletter 与 platform 的最新 ready 发布。
12. **演练放得下。** 两个阶段只读、只发被拒绝的请求，不碰 root 会执行的东西；被接受的尝试端到端（排空、取 bundle、
    agent 收敛）留给 PR 7 与 PR 9 之后的验收。

## 只有 CI 或演练能证明

- Bazel 目标（新 BUILD 条目、`deployment_test_host_converge`、`test_daemon_host`）与 `test_release_ledger_contract`
  只在 CI 跑；本地按模块用同一锁定依赖跑过。
- 真实 CEL 准入、kubelet 建父目录、收敛接受它、只读挂载看到后建的子目录、重启后布局不变：只在 `Clean VPS drill`。
- 真实 ghcr.io 匿名拉取 blob（重定向到包 CDN）未经验证；PR 7 的收敛 job 第一次运行时看 `error_code`。

## 合并顺序与后续

- 本 PR 独立于 PR 7；PR 7 依赖本 PR 的方法与 host 视图，且须以远小于 agent 回显等待（默认 120 s）的间隔轮询
  `GetNodeStatus?view=host`，否则 root 收不到回显（`TRANSPORT_UNCONFIRMED`）。
- 准入：生产主机早于准入策略，不受影响；在 PR 2 之后、本 PR 之前新装的主机会拒绝新模板，直到 `host-arm`（PR 9）送来
  新策略，届时按 `platform/k3s/admission/README.md`「Delivery」处理。
- 合并前最后一个提交把本文件移到 `docs/history/handoff/<日期>-host-daemon-rpc.md`，并把系列文件第 6 项改为已合入。

# 守护进程 RPC：SetHostIntent、StartHostConverge 与 GetNodeStatus.host

Branch: claude/project-thread-299qaa-daemon-rpc
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

系列 `handoff/host-converge-github.md` 的 PR 6。设计与规则见
`platform/src/personal_cloud/deployment/README.md`「Host converge」和 `contracts/host-converge-v1/README.md`
「The daemon's side」。GitHub 操作 VPS：下面没有一步要谁在 VPS 上做什么。

## 已完成（分支已推送，PR 待 CI 与演练）

- proto：两个新方法、`GetNodeStatus` 的 `view=host` 与 `NodeStatus.host`、`HostConverge.agent_request_id`、五个原因码；
  Schema 重新生成；buf lint/format/breaking、api-linter、profile_breaking 与 `gen_schema --check` 本地通过。
- 守护进程：`host_converge.py`、`host_store.py`（同一 SQLite 的两张新表）、`host_protocol.py`、`host_files.py`、
  `bundle_fetch.py`；controller、router、status daemon 接线；`store.py` 只加只读的 `resume_receipt`；`intent.toml` 的
  `[host_converge] enabled = true`。
- 挂载与准入：pod 只挂父目录 `/var/lib/personal-cloud/host-converge`（`DirectoryOrCreate`），读写、只读各一次；
  准入白名单只加父目录，四个新用例。收敛回滚保留它自己建的父目录。
- 测试：`test_host_converge.py`（53 个）、transport、boundaries、proto、收敛的父目录与回滚各例；演练 `daemon_host.py`
  的 `daemon_host_unarmed`（收敛前）与 `daemon_host_armed`（host_agent 后，含一次重启）及其离线测试。

## 决定与理由

1. **只挂父目录。** kubelet 只在缺失时建 root 0755 的空目录，正是布局的父目录，收敛和 arm 都接受；子目录若由
   kubelet 建会被拒（`CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`）。收敛回滚即使父目录是本次建的也保留它：pod 可能
   中途挂上，删掉会让 pod 拿着脱离的目录一直报 unarmed。
2. **合同码是答复。** `UNARMED` 等写在 200 答复的 `code`；调用方错误、保持与开关用 RPC 错误；依赖失败
   `error_code: UNAVAILABLE`，意外 `INTERNAL`。拒绝不存储。
3. **host 视图按需。** 只有 `?view=host` 加 `host`，要发布 Bearer（也算回显所需的机器请求）；默认视图与 Fleet 不变。
4. **两个请求 ID。** 调用方的 `request_id` 是 API 幂等键与闸门键 `host-<request_id>`；root 看到守护进程每次受理
   新生成的 uuid4（`agent_request_id`）。设计与合同要求每次尝试新 uuid4，root 按 `(request_id, audience)` 重放；
   沿用调用方 ID 会在记录淘汰后或 root 状态恰好点名它时把旧答复当新结果。
5. **SetHostIntent 整体替换，无 request_id。** 四个字段是按内容寻址的一份声明：同样输入答同一 etag；较低
   `(epoch, sequence)` 为 `HOST_INTENT_STALE`，超时重试遇到更新的意图也如此，PR 7 读作“已被取代”。AIP-155 的例外
   写在服务头与方法注释。令牌只入不出。
6. **期限。** 排空 60 s、取 bundle 300 s（写入至多在受理后 360 s），`received` 120 s 与终答 3000 s 都从写入算；
   总长约 3360 s，在收敛 job 60 分钟之内。取 bundle 的令牌与正文都逐块对照同一期限；取完时若已到开始保持的期限
   （留 30 s 宽限），就不写请求、以 `UNAVAILABLE` 结束，保持始终覆盖写入。
7. **期限先于 root。** 每步先读状态、再取时间、先判期限：迟到的 `received` 不推进、不延长保持；期限后不回显，
   root 便答 `TRANSPORT_UNCONFIRMED`、不改主机。终态即使晚到也照收。保持上限是当前期限加 30 s 宽限，只覆盖执行
   期限那一步的迟到。
8. **`received`。** 点名 agent 请求 ID，或不点名、异于写入前基线且不早于写入秒；不点名的新终态（`HOST_BUSY`、
   `REQUEST_*`、步骤 3 的锁死）以其码结束。先记 `sent` 再 rename；重启后期限未过就补 rename，过了就丢弃并以
   `UNAVAILABLE` 结束（root 没见过，不触发停滞规则）。
9. **闸门。** begin 前先记 `beginning`；凡可能发过 begin 的结束都 resume 自己的键，Newsletter 对没 begin 过或被别的
   键占着的键答冲突、不改动，视为结束。尝试只按列更新，旧副本不会把闸门写回空。
10. **停滞规则。** 迹象是 `status.json` 与 `arm.json` 的摘要；上次停滞、意图相同、迹象未变，则再答该码。
11. **开关。** `enabled = true`：生产在 PR 9 arm 前答 `UNARMED`。
12. **旧守护进程。** 新路由答 `NOT_FOUND`、`view=host` 答 `INVALID_ARGUMENT`；PR 7 把它们与 `UNIMPLEMENTED` 都读作
    `HOST_INTENT_UNSUPPORTED`（与原设计说法不同）。
13. **`INTENT_NOT_CURRENT`** 只比 Newsletter 与 platform 的最新 ready 发布；只有 Codex 网关或 KV 的发布不影响。
14. **保持期内的重试。** 新的创建、继续与对账答 `HOST_CONVERGE_IN_PROGRESS`；已受理者的重试照旧答复（AIP-155）。
15. **演练。** 两个阶段只发被拒绝的请求；被接受的尝试端到端留给 PR 7 与 PR 9 之后的验收。
16. **发布范围含 Fleet。** `fleet/telemetry/v1` 引用 `runtime.proto`，Bazel 会连带发布 Fleet 的 Worker 与静态资源；
    行为不变（Fleet 报告从不带 `host`），任何 `runtime.proto` 改动都如此。

## 只有 CI 或演练能证明

- Bazel 目标（新 BUILD 条目、`test_platform_runtime` 读 `host-converge-v1/fixtures/intent.json`、
  `test_release_ledger_contract`）只在 CI 跑；本地按模块用同一锁定依赖跑过。
- 真实 CEL 准入、kubelet 建父目录、收敛接受它、只读挂载看到后建的子目录、重启后布局不变：只在 `Clean VPS drill`。
- 真实 ghcr.io 匿名拉取 blob 未经验证；PR 7 的收敛 job 第一次运行时看 `error_code`。

## 上线后检查

本 PR 的平台发布到达仍未 arm 的生产主机，带新卷与准入白名单。只从 GitHub 与 Fleet 读：

- 合并 SHA 的 Deploy 里平台与 Fleet 发布成功，Fleet 显示 `platform-runtime` 在该 SHA 上 ready。
- 同 SHA 的 Personal cloud reconcile 干净；之后第一次定时运行仍干净；host converge v2 的下一次运行
  （`handoff/host-converge-v2-acceptance.md`）没有 `CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`。

## 合并顺序与后续

- 本 PR 独立于 PR 7；PR 7 依赖它的方法与 host 视图，须以远小于 agent 回显等待（默认 120 s）的间隔轮询
  `GetNodeStatus?view=host`，按 `agent_request_id` 对照 `host.agent.request_id`。
- 准入：生产主机早于准入策略，不受影响；PR 2 之后、本 PR 之前新装的主机会拒绝新模板，直到 `host-arm`（PR 9）
  送来新策略（`platform/k3s/admission/README.md`「Delivery」）。
- 合并前最后一个提交：本文件移到 `docs/history/handoff/<日期>-host-daemon-rpc.md`（`Status: merged`），系列文件
  第 6 项改为已合入，并新建 `handoff/host-daemon-rpc-acceptance.md`（`Branch: none`、`Status: follow-up`、
  `Area: platform, vps`、`Check: actions: personal-cloud-reconcile.yml since=<合并次日> branch=main event=schedule
  min=1`），写入上面的上线后检查。

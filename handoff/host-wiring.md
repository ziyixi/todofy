# 工作流接线：收敛 job、私有通道与只读的对账（系列 PR 7，暂停）

Branch: claude/project-thread-299qaa-host-wiring
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

系列 `handoff/host-converge-github.md` 的 PR 7。owner 额度将尽，2026-12-15 按指示暂停：分支照原样推送，未开 PR，
未跑完本地检查，也没有复核。PR 6（#805）已合入并发布；本分支已合入当时的 main。GitHub 操作 VPS：下面没有一步要谁
在 VPS 上做什么。

## 已在分支上（未验证）

- CI：去掉打包、上传、`vps-bundle-publish` 与 `intent` 的 `continue-on-error`，失败即失败；只读 verify 仍告警。
  `intent` 把规范意图与令牌作为产物上传，verify 从产物读。原因：main 上第一次运行（PR 6 合入的那次 CI）里 GitHub
  以 “may contain secret” 丢掉了 `token` 这个 job 输出，verify 只告警 `HOST_VERIFY_INTENT_MISSING`；
  bundle 镜像（唯一一层未压缩 tar）与它的 attestation 都核对通过。
- `tools/deploy-state/host_input.py`：按发布的平台提交找 CI 签发的意图产物并核对。
- `tools/vps-release/host_converge.py`：`SetHostIntent`、`StartHostConverge`、每 10 s 轮询 `view=host`，
  按 `agent_request_id` 对照 root；`NOT_FOUND`、`UNIMPLEMENTED`、`INVALID_ARGUMENT` 读作 `HOST_INTENT_UNSUPPORTED`，
  `HOST_INTENT_STALE` 读作已被取代；只打印提示，从不失败。
- Deploy 的 `VPS host converge` job（`vps-production`，在三个 VPS 发布 job 之后）；单独派发的
  `vps-host-converge.yml`（只重发守护进程存着的意图，从不签发）。
- `private_lane.py`：收敛进行中算忙，`source` 拒绝 `PRIVATE_HOST_CONVERGE_ACTIVE`；收敛 job 在私有锁被占用时有上限地
  等待，超时打印 `PRIVATE_LANE_BUSY`。部署命令行把 `HOST_CONVERGE_IN_PROGRESS` 当作忙；对账只读并打印主机状态。
- `docs/ci-cd.md` 等文档改到一半（最后一个 “unfinished” 提交）。

## 接手的确切步骤

1. 检出本分支，`git merge origin/main`。
2. 通读 `git diff origin/main` 并补完：`docs/ci-cd.md`「host-converge」一节、`config/github-workflows.toml` 的
   purpose、CI 指标；系列文件第 7 项指向本文件。
3. 本地检查：ruff 0.17.7（check 与 format）、`.github/scripts` 里 workflow、private_lane、reconcile、vps_host、
   vps_host_converge、deploy_state、bazel_ci、metrics、workflow_sources、rebuild_parity、python_types（带
   `--with mypy==2.4.1` 在该目录跑）各测试，`tools/vps-release`、`tools/deploy-state`、host-bundle 的测试，actionlint、
   ShellCheck、zizmor，`handoff_check --profile public` 与 `doc_links.py`。不在本机跑 Bazel。
4. 按三个视角复核（生产安全与串行、工作流安全、仓库与 CI），修完再推送，开 PR（attribution、assignee、reviewer），
   等分支 `CI gate` 与 `Clean VPS drill` 通过。
5. 合并前最后一个提交：本文件归档到 `docs/history/handoff/<日期>-host-wiring.md`（`Status: merged`），系列文件第 7 项
   标为已合入；上线后检查写成 `Branch: none` 的跟进文件：main 下一次平台发布里 Deploy 的收敛 job 打印 `HOST_UNARMED`，
   publish、intent、verify 都通过。

## 调查时定下的（待复核时确认）

- 收敛 job 需要三个 VPS 发布 job，job 级 `continue-on-error`（运行器或检出坏了也不让 Deploy 变红），
  检出 `github.sha`；意图按发布的平台提交找，不按触发 Deploy 的那次运行；先存意图再等私有锁。
- 私有锁等待与开始门槛各 600 s，保证回显落在 55 分钟内；产物保留 30 天。
- 对账修复模式等不到终态时以 not_compared 结束、退出 0 并告警；owner 显式的 resume 用尽预算仍为红。
- 同一提交重跑出不同 tar 会让 publish 红（`BUNDLE_IMAGE_TAG_TAKEN`），保留为红：同一提交两份 bundle 是真缺陷。
- 收敛最长约一小时会让 Deploy 的串行组等它；接受并写进文档。PR 9 的 `host-arm` 只在没有 main Deploy 运行时派发。

## 之后

PR 8（observer、Fleet、Home）与 PR 9（`host-arm`，合入后由 agent 派发一次）照系列文件；PR 9 之前生产一直未启用 agent。

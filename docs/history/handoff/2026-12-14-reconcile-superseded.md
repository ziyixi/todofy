# Reconcile comparisons pass over a newer main they find under the lock

Branch: claude/project-thread-299qaa-reconcile-superseded
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: reconcile, infra, ci

## 已完成

- Personal cloud reconcile 的比对任务（基础设施、VPS、每个 Worker）在拿到各自的生产锁后发现 `main` 已前进时，
  不再失败：基础设施与 VPS 的重新核对步骤写 `superseded=true`，在摘要里说明，并跳过之后的每一步；Worker 比对的
  `control.py prepare --repair --expected-main-sha` 答 `superseded=true`（事件 `reconcile_superseded`），共享配方在
  选源之后凡是比对、构建、部署或记录的步骤（含 Model Router 的连接检查）全部跳过，源码检出与读取代码树仍运行。三者都以 `success` 结束，与 `context` 在任何锁之前遇到更新
  `main` 的做法一致。
- `Require resolved infrastructure drift` 只在 `superseded=true`、基础设施任务成功且没有任何状态时放行；比对到的
  `needs_manual` 与 `repairable` 照旧失败，任务失败、`main` 回答不是完整提交 SHA 也照旧失败。
  `Require the private lane result` 不读这个标志，仍对仍成立的 lane 失败报红。
- owner 派发的 VPS `resume` 与 Worker `record` 在 `main` 已前进时仍失败（`RECONCILE_MAIN_CHANGED`），由 owner 在
  `main` 上重新派发。发布路径不变：CI、lane 与配方检查不传 `expected_main_sha`，release 不会部署一个已被取代的源。
- 基础设施摘要（`infra_state.py reconcile`）对不自动修复的计划逐地址列出固定原因码，地址与计划地址表同样脱敏
  （未写在已提交配置里的 for_each 键与表里同号的占位）；在 Infra apply 的 `expect` 之后另给一行只带 `-f expect=`
  的 `gh workflow run infra-apply.yml --ref main` 命令，紧挨“只在 main 仍是摘要的 Source 时派发”的提示，从不带
  `confirm_destructive`、`export_handoff` 或接收方指纹。
- 文档：`docs/ci-cd.md`（新节 “A newer main under the lock”，交付核对与“看计划、应用变更”两行）、
  `infra/README.md`、`tools/cloud-release/README.md`、根 `AGENTS.md` 的交付证据一句。
- 评审后的第二个提交只改文档：被跳过的比对何时再比对并不相同。基础设施与 VPS 由更新 `main` 自己 CI（或其后 lane）之后的
  对账再比对；Worker 只在每日定时、lane 自己的每日运行之后的对账和手动 `check`/`repair` 里比对，更新 `main` 的对账不比对
  Worker，所以被跳过的 Worker 比对要等下一次这类运行。Home 把 GitHub 自己发起、这样成功结束的对账算作成功，会清掉此前的
  `actions_reconcile_failed`（包括前一天每日运行发现的 Worker 漂移），虽然它在那里什么都没比对；基础设施与 VPS 在运行摘要里
  写明，Worker 只在选源步骤日志里写 `reconcile_superseded`。新节也写明 `RECONCILE_MAIN_UNVERIFIED`（任一修订不是完整
  提交 SHA；`gh api` 读 `main` 失败时在此之前以 gh 自己的错误失败），并把首句改为“拿到锁的比对任务”。第一个提交的说明里
  “更新的 main 反正会有自己的对账”只对基础设施与 VPS 成立，以本节为准。
- 合并带 `Release-All: true`（写在 squash 提交的 trailer 块里）：本分支改了共享配方（`worker-release.yml`，以及经
  `:artifact` → `:control` 进入 `//tools/cloud-release:worker_recipe` 的 `control.py`），其中 Model Router 连接检查步骤的
  `if:` 是金丝雀不走的分支，`docs/ci-cd.md` 要求这种改动带 trailer（拿不准时也带）。没有 Worker 的部署内容改变，所以
  全部发布只是用同样的内容重新部署；`prepare` 新增的跳过分支只在 `--repair --expected-main-sha` 下可达，只有对账的
  Worker 比对会走到它，任何发布都不会。

## 实测证据

- 本地（不跑 Bazel）：`.github/scripts` 的 `test_reconcile_workflow`、`test_worker_release_workflow`、
  `test_infra_workflow`、`test_private_lane_workflow`、`test_workflow_sources` 通过；`test_workflow_lint`（本地构建的锁定
  actionlint、ShellCheck、zizmor）、`test_python_lint`、`test_python_types` 通过；`infra/tests` 的 `test_infra_state`
  与 `test_reconcile` 通过；`tools/cloud-release/tests` 全部通过。
- 新增用例：两个重新核对步骤在桩 `gh` 下对同一、更新、读不到、非完整 SHA 与缺源各行的退出码与输出；被取代后每个后续
  步骤的 `if` 为假；以子进程运行真实 `control.main` 的 Worker 比对（被取代时退出 0、只读 `main` 一次、不读回执）
  与回执补全（仍失败）；`Require resolved infrastructure drift` 的状态、标志与任务结果组合；原因表与地址表同号的
  占位（去掉同号修正时该用例失败）；复制即用的派发命令只含 `expect`。
- 第二个提交（只改文档与本文件）后重跑并通过：`docs_audit`；`tools/handoff` 的 `handoff_check.py --repo .`、
  `test_handoff_check`、`test_handoff_reap`；`.github/scripts` 的 `test_reconcile_workflow`、`test_worker_release_workflow`、
  `test_infra_workflow`、`test_private_lane_workflow`、`test_rules_registry`；私有仓库对公开 handoff 的只读隐私扫描（0 条）。
- 未做：没有在 Actions 上实测；没有跑 Bazel 与分支 `CI gate`。本机上 `.github/scripts` 的 `test_bazel_ci`（私有 Bazel 截止
  时间日志用例）与 `test_private_release_workflow`（私有发布诊断）因环境失败，`infra/tests` 的 `test_platform_export` 与
  `tools/handoff` 的 `test_private_name_contract` 需要 Bazel 提供的输入而没有运行；它们都不涉及本分支改动的文件，由 CI 覆盖。

## 上线后检查

- 合并后的 `main` CI：squash 提交带 `Release-All: true`，所以全部 14 个 Worker 用不变的代码真正发布一次，不跑配方检查
  （`git log -1 --format='%(trailers:key=Release-All)' <squash SHA>` 应打印这一行）。若只看到金丝雀发布和配方检查，
  说明 trailer 没落进 squash 提交的 trailer 块，按 `docs/ci-cd.md` 补一个带 trailer 的提交。
- 下一次在等锁期间 `main` 前进的自然对账以 `success` 结束，并写明未比对（基础设施与 VPS 在摘要，Worker 在选源日志）；
  基础设施与 VPS 由更新 `main` 的对账再比对，Worker 由下一次每日运行、lane 每日运行之后的对账或手动 `check` 再比对；见
  `handoff/reconcile-superseded-acceptance.md`。

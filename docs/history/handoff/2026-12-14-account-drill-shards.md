# New account drill: tests in CI's groups, one job each

Branch: claude/project-thread-299qaa-drill-shards
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: ci, rebuild

## 已完成

- `.github/workflows/account-drill.yml` 从单个 job（改写后在一台 runner 上以 `--local_test_jobs=2` 跑全部受影响测试，最近
  成功运行的测试步骤约 23 分钟，其中约一半是排在最后逐个跑的 exclusive 测试）改为三段：
  - `plan`：跑一次 `account_drill`（合成账户改写），`bazel query --output=xml` 查出读到改动文件的测试，再跑
    `python3 tools/bazel/ci/drill_shards.py plan`。它用 `plan.target_groups`（与 CI 相同的分组：node、python、check，
    workerd 按 `test_durations.json` 装进 3 个分片，浏览器 2 个分片）分组，各组并集不等于查出的全部测试、一个测试出现在两组
    或出现 `run.py` 不认识的组就以固定码失败（缺的标签写到 stderr）。它把改写存成 `git diff --binary` 补丁（新文件以
    intent-to-add 计入），连同 `plan.json`（提交的 code tree、分组、测试表、补丁与 `changed.txt` 的 SHA-256）作为本次运行的
    artifact 上传（保留 1 天），输出 matrix、`has_work` 与 `plan.json` 的摘要。
  - `tests`：每个 CI 组一个 job（`fail-fast: false`），只还原 main 上同一缓存族的 action cache（与 `ci.yml` 的 checks
    相同的 key，从不保存缓存），下载 artifact 后 `drill_shards.py apply`：`plan.json` 的摘要必须等于 plan job 的输出，
    code tree 相同、checkout 干净，应用补丁后本 checkout 的改动清单与整份差异的摘要必须等于计划里记的，才运行
    `run.py --group <组> --keep-going`。`has_work` 为 false 时整段跳过。
  - `gate`：plan 成功，且 `has_work=true` 时所有组成功、`has_work=false` 时组 job 为 skipped，才通过；没有测试可跑算通过，
    Home 读运行结论，不会因此报 `actions_account_drill_failed`。
- `tools/bazel/ci/run.py` 加 `--keep-going`（给 Bazel 加 `--keep_going`：某个目标构建失败时仍构建并测试本组其余目标；测试
  失败本来就不中断一组，Bazel 的 `--test_keep_going` 默认开启；CI 的组不传，行为不变），主体移进可测的 `main()`。
- push 触发路径加上演练实际执行的 `tools/bazel/ci/drill_shards.py`、`plan.py`、`run.py`。
- 触发收窄为只在 `main` 的 push（重建路径变更时）、每周定时和手动触发时运行，分支推送不再启动它：它不在 `CI gate` 里，
  却在每个碰到宽路径的分支推送上占 CI 的并发额度（2026-12-15 01:38Z 有 7 个在跑、4 个排队）。要核对分支就在该分支手动触发。
  `test_account_drill_workflow.py` 新增一项断言 push 只认 `main`、保留定时与手动触发。
- 测试：`tools/bazel/ci/test_drill_shards.py`（新 `//tools/bazel/ci:drill_shards_test`，进 `:check`）用真实 git 仓库覆盖
  分组覆盖断言、丢测试即失败、空查询即无工作、补丁往返（含二进制与新文件）、摘要不符、另一 code tree、不干净的 checkout、
  被忽略的新文件导致整份差异不符；`test_ci.py` 覆盖 `--keep_going` 只在 `--keep-going` 时出现；
  `.github/scripts/test_account_drill_workflow.py`（审计套件自动发现）钉住三段结构、空矩阵守卫、缓存只还原且与 CI 同 key、
  apply 在测试前、`--keep-going`、gate 的各种结果组合与触发路径。
- 文档：`docs/rebuild.md`、`docs/rebuild-verification.md`、`tools/bazel/ci/README.md`。`docs/ci-cd.md` 不描述这个演练，未改。

## 实测证据

- 本机（macOS，未跑 Bazel）：`python3 -m unittest discover -s tools/bazel/ci`（217 项，含新增的 11 项，Python 3.14；
  `test_drill_shards.py` 另在 runner 同版本的 Python 3.12 下通过）；`.github/scripts` 的 `test_account_drill_workflow`、
  `test_workflow_lint`（锁定的 actionlint 1.7.12、ShellCheck、zizmor 1.33.1，全部零问题）、`test_wrangler_configs`、
  `test_dependency_workspaces`、`test_private_checkout`、`test_rebuild_parity`、`test_rules_registry`、`test_audit_sources`
  通过；锁定的 Ruff 与 mypy 对改动文件无新问题。
- 本机 `test_bazel_ci.py` 有 4 项私有截止时间用例失败，是 macOS 的 BSD 工具差异，与本改动无关（仅 macOS 失败；本分支未在 Linux 上运行，交 CI 覆盖）。
- 演练本身（改写、查询、分片运行）只在 GitHub runner 上跑：本分支自己的 `New account drill` 运行即验收，墙钟时间取自该
  分支运行：全部通过；计划 job 3 分钟，最长的分组（workerd-1）7.4 分钟，不排队时端到端约 11 分钟（目标 10 至 14 分钟；原单 job
  的测试步骤约 23 分钟）。当时 runner 池已满，分组排队，整次运行墙钟 43 分钟。（合并后由主机 converge 分支补记。）

## 上线后检查

- 合并后 main 的 push 会触发一次演练（本 PR 改了 `account-drill.yml`），之后每周四定时运行；Home 读 main 上的结论。
  定时运行的验收是一份 `Branch: none` 的 follow-up（Area `ci, rebuild`），由每日文档整理按其 `Check:` 自动核销。
- 合并本身不发布任何 Worker、镜像或私有版本；只改 CI 工作流、CI 工具与文档。

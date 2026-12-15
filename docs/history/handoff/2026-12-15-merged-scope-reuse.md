# Reuse merged pull requests' green checks on main

Branch: claude/project-thread-x90q4s
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: ci

## Done

- 新复用范围 `merged`：main push 的代码树没有绿色分支运行（main 在合并前已前进，`NO_GREEN_TREE_RUN` 或
  `NO_USABLE_PLAN`）时，Changes 的 baseline 读 main 自基点以来最新 4 个 first-parent 提交各自 squash 合并的 PR
  （`commits/{sha}/pulls`，`merge_commit_sha` 等于该提交），按 `full` 的同一套证明找其 head 代码树的绿色分支运行与
  push plan，并从 `refs/pull/<n>/head` 取回 head（分支合并后已删）。plan 步骤对每个 head（新的先）只在它的运行查过、
  仍被选中、且不是 `main_always` 的叶子上跑 Target Determinator，输入没变的叶子不再重跑；发布、recipe 与
  `main_always` 照旧。任何读取或比较失败都只是少省一些，不会让运行失败。
- 日志：baseline 一行 `MERGED_HEADS commits=<n> heads=<n> lookup=complete|LOOKUP_FAILED`，plan 步骤每个 head 一行
  `MERGED_REUSE head=… run=… proven=… dropped=… comparison=compared|failed`；`REUSE_SHADOW` 的 scope 为 `merged`，
  `metrics.py reuse` 单列计数。gate 对 `merged` 同样要求 run ID；`merged` 的运行代码树不同，Worker 归档照常在 main 构建。
- 文档：docs/ci-cd.md 范围表与合并一节、tools/bazel/ci/README.md、AGENTS.md 复用一句。
- 依赖修复 CI 抖动线程的增量分支计划（public PR 720）的 `plan.verified_document` 与同一套绿色运行证明。

## Evidence

- 本地：`tools/bazel/ci` 下 test_ci、test_releases、test_metrics、test_merge_ready 共 202 个用例通过；
  `.github/scripts/test_bazel_ci.py` 64 个通过；ruff check/format 通过（plan.main 复杂度 17、语句 68，未超上限）。
- 12-15 测得：main 最近 40 次运行里有判断的 7 次全是 `NO_GREEN_TREE_RUN`；50 次 squash 里 48 次合并时落后 main。

## After merge

- 看第一个 `NO_GREEN_TREE_RUN` 的 main 运行的 Changes 日志：`MERGED_HEADS ... lookup=complete` 与 `MERGED_REUSE`
  行。若 `lookup=LOOKUP_FAILED`，先查 `commits/{sha}/pulls` 是否需要 Changes 作业的 `pull-requests: read` 权限。

# 绿色分支在 main 前进后直接合并；网站浏览器测试不再重试

Branch: claude/project-thread-x90q4s
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: ci, website

## Done

- 新增 `tools/bazel/ci/merge_ready.py <head>`：只读本地 Git，判断绿色分支能否直接 squash 合并到已前进的 main。
  `UP_TO_DATE`、`NO_SHARED_FILES` 输出 `MERGE_READY`（退出 0）；`CONFLICT`、`SHARED_FILES`（两边自合并基点起改了同一路径，
  改名按新旧两条路径算，最多列 20 条）输出 `MERGE_MAIN_FIRST`（退出 1）；未知修订或 Git 失败退出 2。
  `:merge_ready_test` 在合成仓库上覆盖这些情形，并进了 `//tools/bazel/ci:check`。
- AGENTS.md 的合并规则、docs/ci-cd.md 新节「Merging a green branch」、CI 工具 README，以及规则巡检、CI 健康、分支清理、
  文档整理、依赖升级几份手册改为：main 前进时先问这个脚本，`MERGE_READY` 就直接以该 head 合并，只有 `MERGE_MAIN_FIRST`
  才合入 main 一次再等 CI。几处写着「main 代码树须与绿色分支相同」的发布说明改为指向这一节。
- 网站 Playwright 配置去掉 CI 下的 `retries: 2`，改为一律 0，让不稳定的用例直接变红。

## Remaining

- 无。网站浏览器测试在不重试的前提下反复跑没有出现失败，没有需要修的用例。

## Merge order

1. 本 PR（公开）。
2. 私有仓库同名分支的文档改动；不移动父仓库的 gitlink，下一次 pin 自然带上。

## Evidence

- main 最近 40 次 push 运行里，有复用判断日志的 7 次全是 `none`（`NO_GREEN_TREE_RUN`）：main 运行合并了多次 squash，
  同树复用基本不再生效，main 本来就在合并后的代码树上跑累计计划。
- 2026-12-09 起 main 上 50 个 squash 合并里，48 个合并时 main 已前进；其中 29 个与 main 的新提交没有共同改动的文件
  （本工具会直接放行），19 个有（多为 docs/ci-cd.md、AGENTS.md、pnpm 锁文件），需要先合入 main 一次。
- 网站浏览器测试本机两轮、全部 `--retries=0`：6 个目标各 `--repeat-each=6` 共 408 次，再在两个占满 CPU 的进程旁
  `--repeat-each=10` 共 680 次，0 次失败。分支 CI 的 browser 两个分片在不重试的配置下也通过。
- GitHub merge queue 只对组织拥有的仓库开放，本仓库属个人账户；改分支保护也只由 owner 操作。

## After release

- 下一次 CI 健康与规则巡检运行合并时按新规则走：看它们的 PR 是否只合入 main 至多一次。

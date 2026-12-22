# 「自动化」应用（flows）第一版

Branch: claude/project-thread-wpy1b0
Status: blocked
Updated: 2026-12-23

把几个应用之间的小联动放进一个自己的流程应用。第一版两条流程：论文或 PDF 的链接进书架并建一条阅读任务；网页变了先判断值不值得看，再建任务或
安静记下理由。owner 2026-12-22 已定，不用再等点头；为省额度暂停，谁接手都可以直接往下做。设计、接口、流程文件格式、引擎、
安全边界、切换办法和验收都在 [flows/docs/design.md](../flows/docs/design.md)。

## 顺序与现状

1. 书架补接口（GetBook、同一个网址只收一次）：已合并（#1135）。
2. 应用 `flows`：做了约两成，就是本分支的内容；引擎、节点、流程文件、提示词、助理工具、网页、备份监控的登记都没开始。
3. 切换网页变化那条流程，看到真实变化走通，再删 Watch 里通往 Tasks 的代码：没开始。
4. 流程文件走设置的快速通道：没开始，可以很晚。

本分支的提交说明带 `[skip ci]`，因为还不能通过检查。继续做时正常提交，CI 就会跑；squash 合并的说明里不能留这个标记，否则
main 的运行也会被跳过。

## 骨架

骨架里已有：
- `proto/flows/ui/v1/`（`FlowsUiService`：ListFlows、ListStarters、PauseFlow、ResumeFlow、StartRun、ListRuns、
  SummarizeRuns、GetRun、RetryRun）和 `proto/bazel/packages.bzl` 的一行。`//proto:check` 53 项过 52 项；没过的
  `//proto/tools:api_lint_test` 是 `StartRun` 的 `core::0136::response-message-name`，例外注释已加，还没重跑。
- 图标 `workflow`（`packages/ui-shell/src/icon-paths.ts`、`dashboard/web/src/components/status.tsx`）。
- `tools/new_app.py flows …` 的产物；`flows/app.toml`、`flows/wrangler.toml` 和各 BUILD 已改成目标样子。

骨架里还要修：
- app.toml、wrangler.toml 改过之后没有重跑生成器：`tools/service-catalog/catalog.py`、
  `tools/service-catalog/rebuild_order.py --write`、`.github/scripts/drift_desired.py`、`tools/cloud-config/generate.py`、
  `tools/service-catalog/inventory.py --generate`。
- 编号：记忆应用（todofy#1137）占了 Worker 42、入口顺序 41 与位置 44、开发端口 8804；`flows` 用 43、42、45、8805。
  `flows/worker/package.json` 的端口还是 8804，要改。
- `flows/worker/package.json` 的依赖照 `books/worker/package.json` 补齐，再 `pnpm install --lockfile-only --ignore-scripts`。
- app.toml 里 books 依赖写了 60 秒和「先下载再回答」，这是错的：书架用自己的闹钟下载（`books/worker/src/fetch.ts`），
  `CreateBook` 马上回答。改成 10 秒并改注释。
- `flows/BUILD.bazel` 引用的 `//flows/web` 还不存在；还缺 worker 的 vitest 配置、测试目录、CLAUDE.md、AGENTS.md、docs、web。
- 新应用第一个 PR 要碰的所有文件，照 todofy#1137 的 diff 做，最全最新（infra 的 access 与 storage、`EXPECTED_OBJECTS`、
  `storage/wrangler.toml` 的两个备份名单、`contracts/backup-retention-v1/implementations.json`、ops-v1 的信号清单、
  Home 的 `labels.ts` 与 `alert-guidance.ts`、`tools/service-catalog/domains.py` 加
  `"FlowsApi": "flows.ui.v1.FlowsUiService"`、`.github/scripts/test_wrangler_configs.py`、`tools/cloud-config/generate.py`、
  各 docs）。
- 记忆应用（#1137）登记时踩过的坑，照着避开：
  - Storage 的状态给每个做恢复演练的应用一个计数，ops-v1 最多 32 个；`flows` 占的是最后一个空位，再下一个应用就要先改这个上限。
  - `.github/scripts:audit_test` 不许抄代码：每个应用最多 20 行，源码和测试分开算。用 #1137 移进共享包的那些，不要从 api 或 memory
    抄：`useChange`（query-kit）、`useHash` 与 `go`（ui-shell/react）、`ownerPage(port)`（offline-shell/vite）、`stubApi`
    （ui-kit/testing）、`DetailRows`（ui-charts/react）。所以 `flows` 的主体最好等 #1137 合并后再做。
  - 新的 Durable Object 应用先写进 `tools/service-catalog/inventory.py` 的 `FIRST_DEPLOY_PENDING`，记下命名空间 id 后再拿掉；
    `assistant/BUILD.bazel` 要有 `source_audit_files(patterns = ["**"])`。
- 书架的数据库在 todofy#1144 里升到第 3 版；那个 PR 与 #1135 只在 `books/docs/design.md` 冲突，两边的文字都留。

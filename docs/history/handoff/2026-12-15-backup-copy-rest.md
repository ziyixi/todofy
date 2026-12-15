# 第二副本剩下的重复代码并入 backup-copy

Branch: claude/project-thread-299qaa-backup-copy-rest
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: backup-copy, tasks, personal-mcp, links, mail-hero, mailsort, watch, dashboard

## 已完成

- 计划第 3 波 W3-c 的 backup-copy 一项（5a，每个包一个 PR）。用 SHARED-CODE 报告和逐个阅读各应用的
  `second-copy.ts` 找出仍在复制的部分，全部并入 `packages/backup-copy`，同一段代码的所有持有者在本 PR 里一起切换：
  - ops-v1 信号：`copyOps` 的警告转成 ops-v1 signal（Tasks、Personal MCP、links、Mailsort、Watch 各有一份）。新增
    `copySignals(facts, now, staleMs, severity)`，严重级别由应用传入自己 proto 的 `WARNING`，包仍不依赖 proto。
  - 过期判断：`second_copy_stale` 是否成立（Mailsort、Watch、Home）。新增 `copyStale(facts, now, staleMs)`。
  - backup-kit 读出的分片转成副本对象，`too_many_parts` 记为 `too_many_objects`（Tasks、Personal MCP、Home）。新增
    `partObjects(parts)`。
  - 从应用的备份状态（`last_key`、`last_backup_at`）得出最新完整备份（Tasks、Personal MCP、Home、Watch）。新增
    `newestOf(state)` 与类型 `LastBackup`。
  - 清单守卫 `isRecord`、`isCount`（Watch、Mail Hero 各一份）：包里本来就有，改为导出。
  - `copyOps` 接受 `null`/`undefined` 的事实并什么都不报，取代 Mail Hero 自己的判空。
- 应用源码只改成调用包；导出的函数名和签名不变，应用测试一行没改，用它们证明行为不变。
- 没有搬的：Mail Hero 的滚动保留（`plan`，登记在 `contracts/backup-retention-v1/implementations.json` 的
  `mail-hero-copy`），以及计划第 5 节列出的 applyRetention、restore、ids、auth、http。`implementations.json` 和
  `exceptions.toml` 未改。
- 仍留在应用里、报告还算作复制的两处，原因见“实测证据”：Tasks 与 Mail Hero 的三个一行转发函数
  （`runSecondCopy`、`secondCopyDue`、`secondCopyFacts`，签名相同），Personal MCP 与 Home 按同一 backup-kit 布局写的
  `deps` 接线。
- 台账 `.github/scripts/shared_code_baseline.json`：只给本分支让计数下降的 owner 降到今天的计数（source：
  dashboard 162→160、links 164→147、mail-hero 87→69、mailsort 426→349、personal-mcp 82→67、watch 393→336）。
  tasks 从 143 降到 131，但仍高于台账 129，条目不变。测试计数没变，没有动 test 条目，也没有新增条目。
- 文档：`packages/backup-copy/README.md`（Copying 末段与 Status 节写明新函数和谁用它们）、
  `packages/backup-kit/README.md`（`manifestParts` 的副本用法指向 `partObjects`）、
  `contracts/ops-v1/IMPLEMENTATION.md` §3l（各应用用 `copyOps`/`copySignals` 构造计数与警告，只有过期界限是应用自己的）。
  各应用 README、AGENTS 与 docs 只描述行为和 `second-copy.ts` 的位置，行为与位置都没变，无需改。

## 实测证据

- 同一基点（main `9d69895a8`）上 `python3.14 .github/scripts/test_shared_code.py`（`report()`）的前后输出：

  ```text
  # base 9d69895a8
  source: 1934 lines in copied stretches (baseline 2062)
  test: 4133 lines in copied stretches (baseline 4250)
  largest owner pairs: mailsort+watch 1798, mailsort+recall 1127, recall+watch 811, links+watch 604, links+mailsort 590, links+recall 532, dashboard+storage 434, links+model-router 403
  # head（本分支，台账已降）
  source: 1857 lines in copied stretches (baseline 1876)
  test: 4133 lines in copied stretches (baseline 4250)
  largest owner pairs: mailsort+watch 1774, mailsort+recall 1127, recall+watch 811, links+watch 586, links+mailsort 572, links+recall 532, dashboard+storage 434, links+model-router 403
  ```

  逐 owner 的源码计数（base → head）：tasks 143→131、personal-mcp 82→67、links 156→147、mail-hero 74→69、
  mailsort 362→349、watch 353→336、dashboard 166→160、packages/backup-copy 0→0（新代码与任何应用都不相同）。
  `second-copy.ts` 里剩下的复制只有上面说的两处（Tasks↔Mail Hero 10 行，Personal MCP↔Home 11 行）。转发函数是
  应用测试直接调用的接口，去掉它们要改测试的调用方式，超出本 PR“测试只改 import”的约束；`deps` 是各应用自己的
  配置（桶、清单读法、根与 latest.json），两边相同是因为用同一个 backup-kit 布局。
- `.github/scripts` 的 `test_shared_code`（9 项）、`test_app_isolation`、`test_backup_cleanups`、`test_rules_registry`、
  `test_visibility`、`test_lint_coverage`、`test_tsconfig_strictness` 通过，发布探针的 `test_release_probes`（68 项，
  Watch D1 一项按设计跳过）通过；`doc_links.py --repo .`（0 个问题）、
  `docs_audit.py`（17 项）、`test_doc_references.py` 通过。
- `packages/backup-copy`：vitest 5 个文件 47 项通过（新增 `copySignals`、`copyStale`、`newestOf`、`partObjects`、
  守卫和 `copyOps` 判空的用例）；`tsc`（`tsconfig.json` 与 `tsconfig.dom.json`）与 ESLint 无问题。
- 七个应用的 `tsc --noEmit`（各自 `tsconfig.json`）无问题；Tasks、Mailsort、Watch、Home 的 `test/runtime/tsconfig.json`
  无问题；links 的 runtime tsconfig 在本机报 `tools/backup-restore/restore-kit.mts` 一处 `TextDecoder` 选项类型错误，
  在未改动的基点上同样出现，与本分支无关。改动文件的 Prettier 与 ESLint（含各应用的 eslint-suppressions）无问题。
- 应用单元测试（vitest，不含 runtime）：Tasks 130、Personal MCP 166、links 58、Mailsort 234、Watch 164、Home 891 项
  通过，其中包括 Mailsort、Watch、links 读 `contracts/ops-v1` 旧 schema 的 ops golden 测试。各应用的
  `retention-contract.test.ts` 要 Bazel 生成的 `cases.json`，本机没跑（本分支没碰 applyRetention）。
- Mail Hero（node --test）：`second-copy`、`native-ops`、`ops-golden`、`ops-catalog` 共 52 项通过；
  `second-copy-contract.test.mjs` 同样要 `cases.json`，没跑。`contracts/ops-v1/validate.test.mjs` 3 项通过。
- workerd（Miniflare）runtime 测试：Tasks `second-copy`、`ops-catalog`、`cpu`；Personal MCP `second-copy`、`ops`；
  links `second-copy`、`cpu`、`ops-catalog`；Mailsort `second-copy`、`ops`、`cpu`、`api`；Watch `second-copy`、`ops`、
  `cpu`、`api`；Home `second-copy`、`cpu`、`backup`；Mail Hero `native-second-copy-runtime`、`native-ops-runtime`、
  `cpu/native-ops-cpu` 全部通过。Mail Hero 的副本 runtime 测试要用 `MAILHERO_TEST_PYTHON` 指向 Python 3.14：用系统
  Python 3.9 时其中的离线恢复步骤报 `native_invalid_timestamp`，与本分支无关。
- Worker 体积（esbuild 按测试 harness 的设置打包、不压缩，base → head 字节）：Tasks +163、Personal MCP +161、
  links +67、Mailsort +152、Watch +19、Home +224、Mail Hero −115、Todofy +38，离 16 MiB 的共同上限很远。
  没跑 `tools/bundle-size` 本身（它读 `wrangler deploy --dry-run` 的产物，要 Bazel）。
- 没跑的，都不算通过：Bazel（`//packages/backup-copy:check`、各应用 `:check`、`tools/bundle-size` 的
  `bundle_size_test`、`contracts/backup-retention-v1:check` 的 Lean gate），交给 CI。
  `pnpm install --frozen-lockfile --prefer-offline` 的 postinstall 跑了一次已缓存的 `bazel build //proto:materialized`
  生成 proto 模块，此外没有调用 Bazel。

## 上线后检查

- 合并会发布 `@ziyixi/backup-copy` 的全部使用者：Tasks、Personal MCP、links、Mailsort、Watch、Mail Hero、Todofy 与
  Home（Todofy 只因包变了而重发，源码没改）。`packages/backup-kit` 与 `contracts/ops-v1` 只改了 Markdown，不进任何
  发布闭包。没有改 `//tools/cloud-release:worker_recipe`，不需要 `Release-All`。
- 看 main 的 `CI gate` 与上面八个 Worker 各自的发布 job（含发布探针）通过。之后 Home 上这些应用的
  `second_copy_*` 计数与警告应与发布前一致：行为没变，不新增 follow-up 文件。

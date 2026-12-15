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
- 也没有搬、留给后续的 `newestOf` 副本：Mailsort 的 `backupLatest`（`mailsort/worker/src/backup.ts`）和 links 的
  `backupLatest`（`links/worker/src/backup-runner.ts`，它另外报告是否有备份作业在跑）都用同样三行从 `last_key`、
  `last_backup_at` 得出最新完整备份。两个文件都是 `implementations.json` 里登记的清理源（`mailsort`、`links` 的
  `applyRetention`），本 PR 不改登记的保留源文件；以后改成调用 `newestOf` 时，同一 PR 跑这两个应用的
  `retention-contract` 测试。
- Mail Hero 登记的保留源 `mail-hero/cloudflare/src/native/second-copy.ts`（`mail-hero-copy` 的 `plan`）现在用包里
  `manifest.ts` 导出的 `isRecord`、`isCount`，与它原来自己的两行定义逐词相同（包里的 `isRecord` 只是被 Prettier 折成
  两行），行为今天不变。`plan` 本身只处理已解析的列表，但同一文件的 `listed()`、`page()` 用这两个守卫读 Storage 的
  列表答复再交给它：以后改这两个守卫，就改变了 Mail Hero 的滚动保留怎样读列表，那样的改动要同时跑 Mail Hero 的
  `second-copy` 单元测试与 `native-second-copy-runtime` 测试（`second-copy-contract` 直接拿现成的列表调 `plan`，
  不经过这两个守卫）。核对过登记：`implementations.json` 每个清理只有一个 `source` 字段（不是文件列表，backup-kit
  也只登记 `write.ts`）；`facts.py` 和 Lean gate 不读 `source`；`test_backup_cleanups` 只查源文件定义了登记的函数、
  以及每个删除备份的文件都已登记，`manifest.ts` 不删除任何东西。所以 gate 不要求、也没有加登记。这三个 Mail Hero
  测试在 Bazel 里都以 `//packages/backup-copy:lib` 或 Mail Hero 的 `backup_copy_link` 为输入，包一变就会重跑。
- 仍留在应用里、报告还算作复制的两处，原因见“实测证据”：Tasks 与 Mail Hero 的三个一行转发函数
  （`runSecondCopy`、`secondCopyDue`、`secondCopyFacts`，签名相同），Personal MCP 与 Home 按同一 backup-kit 布局写的
  `deps` 接线。
- 合并了 main（先到 `87e2c53fe`：ESLint 10、TypeScript 7 做类型检查、ops-kit 的 `opsCall`、`tools/worker-test` 与
  `tools/cloud-config/tests` 的共享 Worker 测试工具、Tasks 界面改动；检查期间 main 又前进，再合并到 `69afaabe6`：
  Mail Hero 改用 ops-kit 的 `opsError`，另有 Python 锁文件与私有仓库指针的更新）。两边只同时改了 SHARED-CODE
  台账，git 按内容合并；之后在合并后的代码树上跑登记的写入命令 `test_shared_code.py --write-baseline`，每个条目取
  main 的条目与实测值中较小的一个（第二次合并后计数不变，写入命令没有再改台账）。
- 台账 `.github/scripts/shared_code_baseline.json`（对 main 的变化，只降不升，没有新增条目）：
  - 本分支让计数下降的 source 条目：dashboard 162→160、links 164→147、mail-hero 87→69、mailsort 426→349、
    personal-mcp 82→67、watch 393→336。tasks 从 143 降到 131，但仍高于台账 129，条目不变。
  - 写入命令顺带降下的、main 上实测已低于台账的条目（与本分支的改动无关）：source 的 packages/backup-kit 11→9、
    packages/worker-kit 6→4、proto 30→20、recall 210→176、storage 49→47，packages/ui-dom 实测为 0、条目按规则删除；
    test 的 model-router 161→150、storage 307→292。
  - 实测仍高于台账、条目不变（main 上同样如此，都在 20 行余量内）：source 的 tasks 129（实测 131）、todofy 79
    （实测 94），test 的 tasks 159（实测 167）。
- 文档：`packages/backup-copy/README.md`（Copying 末段与 Status 节写明新函数和谁用它们）、
  `packages/backup-kit/README.md`（`manifestParts` 的副本用法指向 `partObjects`）、
  `contracts/ops-v1/IMPLEMENTATION.md` §3l（计数和除 Mail Hero 的 `second_copy_retention_held` 以外的警告都出自
  `copyOps`，只有过期界限是应用自己的；Tasks、Personal MCP、Mailsort、Watch、links 经 `copySignals`，Mail Hero 与
  Todofy 自己把 `copyOps` 的警告映射成信号，Home 同样映射到它自己的条件）。各应用 README、AGENTS 与 docs 只描述
  行为和 `second-copy.ts` 的位置，行为与位置都没变，无需改。

## 实测证据

- 当前 main（`69afaabe6`）作基点，`python3.14 .github/scripts/test_shared_code.py`（`report()`）的前后输出；head 是
  合并 main 之后、写入台账之后的本分支：

  ```text
  # base 69afaabe6
  source: 1934 lines in copied stretches (baseline 2062)
  test: 2863 lines in copied stretches (baseline 2869)
  largest owner pairs: mailsort+watch 1424, mailsort+recall 551, dashboard+storage 434, recall+watch 425, links+model-router 403, links+tasks 318, links+mailsort 274, links+watch 252
  # head（本分支，台账已写入）
  source: 1857 lines in copied stretches (baseline 1818)
  test: 2863 lines in copied stretches (baseline 2843)
  largest owner pairs: mailsort+watch 1400, mailsort+recall 551, dashboard+storage 434, recall+watch 425, links+model-router 403, links+tasks 300, links+mailsort 256, links+watch 234
  ```

  逐 owner 的源码计数（base → head）：tasks 143→131、personal-mcp 82→67、links 156→147、mail-hero 74→69、
  mailsort 362→349、watch 353→336、dashboard 166→160、packages/backup-copy 0→0（新代码与任何应用都不相同）；其他
  owner 与测试计数不变。与合并前在旧基点 `9d69895a8` 上量的逐 owner 变化完全相同。
  `second-copy.ts` 里剩下的复制只有上面说的两处（Tasks↔Mail Hero 10 行，Personal MCP↔Home 11 行）。转发函数是
  应用测试直接调用的接口，去掉它们要改测试的调用方式，超出本 PR“测试只改 import”的约束；`deps` 是各应用自己的
  配置（桶、清单读法、根与 latest.json），两边相同是因为用同一个 backup-kit 布局。
- 下面的检查都在合并 main `69afaabe6` 之后的最终代码树上重跑，JS 依赖按锁文件重新安装（`pnpm install
  --frozen-lockfile --prefer-offline`；第二次合并没有改 `pnpm-lock.yaml`）。
- `.github/scripts` 的 `test_shared_code`（9 项）、`test_app_isolation`（11）、`test_backup_cleanups`（3）、
  `test_rules_registry`（9）、`test_visibility`（5）、`test_lint_coverage`（7）、`test_tsconfig_strictness`（5）、
  `test_doc_references`（2）通过，发布探针的 `test_release_probes`（68 项，Watch 没有 D1 的一项按设计跳过）通过；
  `doc_links.py --repo .`（292 个文件 0 个问题）、`docs_audit.py`（17 项）、`tools/handoff/handoff_check.py --repo .`
  （0 错误 0 警告）、`tools/handoff` 的 `test_handoff_check`（28）、`test_handoff_reap`（5）、`test_merged`（16）
  通过；`test_private_name_contract` 要 Bazel 提供的 `private_name_cases` 模块，本机没跑。Python 用锁定的 CI 依赖组
  （uv 0.13.14，Python 3.14）。
- `packages/backup-copy`：vitest 5 个文件 47 项通过（新增 `copySignals`、`copyStale`、`newestOf`、`partObjects`、
  守卫和 `copyOps` 判空的用例）；TypeScript 7.0.2 的 `tsc`（`tsconfig.json` 与 `tsconfig.dom.json`）与 ESLint 10
  无问题。
- 八个使用者（Tasks、Personal MCP、links、Mail Hero、Mailsort、Watch、Home、Todofy）的 `tsc --noEmit`（TypeScript
  7.0.2，各自 `tsconfig.json`）无问题；Tasks、Mailsort、Watch、Home 的 `test/runtime/tsconfig.json` 无问题；links 的
  runtime tsconfig 报 `tools/backup-restore/restore-kit.mts` 一处 `TextDecoder` 选项类型错误，换回 main 的 links 与
  包源码时同样出现（这些文件在本次合并的几个 main 提交之间没变），与本分支无关。七个改动应用与包的 src、test
  用各自 `eslint.config.js` 跑 ESLint 10（含各自的 eslint-suppressions，`--max-warnings=0`）无问题；改动的 TS
  文件 Prettier 无问题（仓库的 Prettier 只管 TS/JS，Markdown 不归它排版）。
- 应用单元测试（vitest，不含 runtime）：Tasks 130、Personal MCP 166、links 58、Mailsort 234、Watch 164、Home 891 项
  通过，其中包括 Mailsort、Watch、links 读 `contracts/ops-v1` 旧 schema 的 ops golden 测试。各应用的
  `retention-contract.test.ts` 要 Bazel 生成的 `cases.json`，本机没跑（本分支没碰 applyRetention）。
- Mail Hero（node --test，Node 26）：`second-copy`、`native-ops`、`ops-golden`、`ops-catalog` 共 52 项通过；
  `second-copy-contract.test.mjs` 同样要 `cases.json`，没跑。`contracts/ops-v1/validate.test.mjs` 3 项通过。
- workerd（Miniflare）runtime 测试：Tasks `second-copy`、`ops-catalog`、`cpu`（12 项）；Personal MCP `second-copy`、
  `ops`（15）；links `second-copy`、`cpu`、`ops-catalog`（6）；Mailsort `second-copy`、`ops`、`cpu`、`api`（47）；
  Watch `second-copy`、`ops`、`cpu`、`api`（30）；Home `second-copy`、`cpu`、`backup`（8）；Mail Hero
  `native-second-copy-runtime`、`native-ops-runtime`、`cpu/native-ops-cpu`（11）全部通过。Mail Hero 的副本 runtime
  测试要用 `MAILHERO_TEST_PYTHON` 指向 Python 3.14：用系统 Python 3.9 时其中的离线恢复步骤报
  `native_invalid_timestamp`，与本分支无关。
- Worker 体积（esbuild 按测试 harness 的设置打包、不压缩，main `69afaabe6` 的源码 → head 字节）：Tasks +163、
  Personal MCP +161、links +67、Mailsort +152、Watch +19、Home +224、Mail Hero −115、Todofy +38，与旧基点上量的相同，
  离 16 MiB 的共同上限很远。没跑 `tools/bundle-size` 本身（它读 `wrangler deploy --dry-run` 的产物，要 Bazel）。
- 没跑的，都不算通过：Bazel（`//packages/backup-copy:check`、各应用 `:check`、`tools/bundle-size` 的
  `bundle_size_test`、`contracts/backup-retention-v1:check` 的 Lean gate、各 `retention-contract` 与
  `second-copy-contract` 测试），交给 CI。`pnpm install --frozen-lockfile --prefer-offline` 的 postinstall 跑了已缓存的
  `bazel build //proto:materialized` 生成 proto 模块，此外没有调用 Bazel。

## 上线后检查

- 合并会发布 `@ziyixi/backup-copy` 的全部使用者：Tasks、Personal MCP、links、Mailsort、Watch、Mail Hero、Todofy 与
  Home（Todofy 只因包变了而重发，源码没改）。`packages/backup-kit` 与 `contracts/ops-v1` 只改了 Markdown，不进任何
  发布闭包；SHARED-CODE 台账只是检查的输入。没有改 `//tools/cloud-release:worker_recipe`，不需要 `Release-All`。
- 看 main 的 `CI gate` 与上面八个 Worker 各自的发布 job（含发布探针）通过。之后 Home 上这些应用的
  `second_copy_*` 计数与警告应与发布前一致：行为没变，不新增 follow-up 文件。

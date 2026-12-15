# links 与 Tasks 恢复工具剩下的重复并入 tools/backup-restore

Branch: claude/project-thread-299qaa-backup-restore-rest
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: links, tasks

## 已完成

- 计划第 3 波 W3-c 中 5a 的一项："links 和 tasks 的 backup-restore 剩余部分，并入 tools/backup-restore"。按同一 base
  实测，`links/tools/backup-restore.ts` 与 `tasks/tools/backup-restore.ts` 之间还剩 36 行源码相同，分三段：
  - 文件头的 import 和 `APP` 的推算；
  - `download` 函数：取 bucket、选备份、下载 manifest、按本应用的 manifest 段取 part、校验、每表一行 `PASS`；
  - `runTool` 里的 `download` 和 `config` 两个命令。
- `tools/backup-restore/restore-kit.mts` 新增：
  - `appDirectory(url)`：工具所在应用的目录；
  - `D1Section`、`D1Tool` 两个类型；
  - `d1Commands(tool)`：返回 `download` 与 `config` 两个命令。工具只交给它自己的目录、bucket、manifest 段名、
    备份前缀（Tasks 认 `manual/`，links 用默认）、拒绝时举的例子，以及自己的 `readBackup`。
- 两个工具改为调用 `d1Commands` 和 `appDirectory`，删掉各自的 `download` 和这两个命令。`sql`、`verify`、
  `readBackup`、恢复顺序、manifest 格式和恢复规则仍归各应用。没动：applyRetention、restore、ids、auth、http（计划第 5 节）。
- 应用测试一行没改，连 import 都没改：两个工具照旧导出测试用到的 `restoreConfig`、`RestoreError`、`MAX_STATEMENT_BYTES`。
  命令顺序不变，未知命令的提示仍是 `use download, config, sql or verify`。
- 工具包自己的测试新增两项：
  - `appDirectory`；`d1Commands` 的两个命令名和顺序；通过假 wrangler 只取本应用 manifest 段的 part，文件只有属主可读写；
    默认前缀下拒绝 `manual/` 的 `--backup` 和越出备份的 part key；`config` 缺参数时报错，写出的文件与 `restoreConfig`
    一致、权限 600；
  - 工具传入自己的 `pattern`（同 Tasks，日备份或 `manual/`）时，`--backup manual/...` 照常下载并通过校验；不合这个
    `pattern` 的前缀被拒，提示里是工具自己的 `example`，而且拒绝发生在取任何对象之前。
  - 两项共用假 bucket 和读段的辅助函数。去掉 `tool.pattern` 或 `tool.example` 的传递，第二项都会失败
    （本地改代码验证过，已还原）。
- `D1Tool` 的 `pattern` 和 `example` 各有自己的注释。
- 文档：`tools/backup-restore/README.md` 写明 `d1Commands`；kit 和两个工具的文件头注释同步。
  `links/docs/backup.md`、`tasks/docs/backup.md` 只写命令的行为，行为没变，所以没改。
  架构文档、SPEC 和合同都没有提到这段代码。
- 分支以 merge commit 合并了 main 87e2c53fe（没有 rebase，审过的提交不变），合并无冲突。main 之后只多了一个只加
  markdown 存档的提交 7896f6a71，下面的 SHARED-CODE 实测在两者上相同。
- 台账 `.github/scripts/shared_code_baseline.json` 在合并后用登记的写入器 `test_shared_code.py --write-baseline` 重写，
  它只降不升：
  - 本分支的下降：source 的 links 164→120、tasks 129→107；
  - main 自己已经降了、台账还没跟上的计数落到实测值（在 main 上实测也是这些值）：source 的 mail-hero 87→74、
    mailsort 426→362、packages/backup-kit 11→9、packages/worker-kit 6→4、proto 30→20、recall 210→176、storage 49→47、
    watch 393→353，test 的 model-router 161→150、storage 307→292；packages/ui-dom 降到 0 后离开台账；
  - 实测高于台账的 owner（source 的 dashboard 166 对 162、todofy 94 对 79，test 的 tasks 167 对 159，都在 20 行余量内，
    main 上也一样）保持台账值。没有计数上升，也没有新增条目。

## 实测证据

- SHARED-CODE，`python3.14 .github/scripts/test_shared_code.py`，base 是当前 main 7896f6a71（与 87e2c53fe 实测相同）：
  - base：`source: 1934 lines in copied stretches (baseline 2062)`，`test: 2863 lines in copied stretches (baseline 2869)`，
    `largest owner pairs: mailsort+watch 1424, mailsort+recall 551, dashboard+storage 434, recall+watch 425, links+model-router 403, links+tasks 318, links+mailsort 274, links+watch 252`
  - 本分支（合并与写入器之后）：`source: 1862 lines in copied stretches (baseline 1821)`，
    `test: 2863 lines in copied stretches (baseline 2843)`，最大的 owner 对里 links+tasks 从 318 降到 246、排到第 8，
    其余与 base 相同。baseline 合计低于实测，是因为上面三个实测高于台账的 owner 保持台账值。
  - 两边逐个 owner 比较，只有 source 的 links（156→120）和 tasks（143→107）变了。`tools/backup-restore` 仍是 0，
    没有 owner 超过台账加余量。新增的工具包测试没有让任何计数变化。应用测试按要求没改。
  - 上一轮在旧 base 9d69895a8 上实测的 source 也是 1934→1862，test 当时是 4133，main 之后的改动（其中有共享的 Worker 测试工具）把它降到 2863。
- 命令行为对比：同一组 16 个参数分别跑 main 7896f6a71 和本分支的两个工具，输出与退出码逐字相同（只有输出路径里
  两份副本的目录名不同）。参数覆盖：缺命令、未知命令、`config` 各种缺参、输出在仓库内、坏 id、正常写出、重复写出，
  以及 `download` 缺 `--out`、目录在仓库内、坏 bucket、坏前缀、`manual/` 前缀、wrangler 失败、`sql`/`verify` 缺 `--in`。
  两边 `config` 写出的文件除副本路径外相同，权限都是 600。
- `node --test`（Node 26.9.0）结果：
  - `links/tools/test/backup-restore.test.mjs` 10 项通过；
  - `tasks/tools/test/backup-restore.test.mjs` 19 项通过；
  - `tools/backup-restore/test/restore-kit.test.mts` 9 项通过（main 上 7 项，本分支新增 2 项），用 tsx 跑也是 9 项通过。
  - kit 的其他使用者没改，也重跑了：`mailsort`、`personal-mcp`、`watch` 的 `tools/test/backup-restore.test.mjs` 各 5 项
    通过，三个工具用各自 `:restore_types` 的选项做类型检查也通过。
- macOS 上 `/var` 是 `/private/var` 的软链接，工具包原有的 wrangler 一项在默认 TMPDIR 下会失败，main 7896f6a71 上
  也一样（7 项里这一项失败）。把 TMPDIR 设成真实路径后全部通过。CI 在 Linux 上跑，没有这个问题。
- TypeScript 7.0.2（main 已把类型检查换成 7）的 `tsc --noEmit`：用 `:types` 的选项检查 kit 和 kit 的测试，通过；
  用 `:restore_types` 的选项检查 links 工具，通过；用 Worker 的严格选项（含 exactOptionalPropertyTypes、
  noUnusedLocals、verbatimModuleSyntax）检查两个工具和 kit 的测试，也通过。
- `links/worker` 的 `test/runtime` tsconfig 在 Bazel 外报一条 kit 原有的 `TextDecoder` 类型错误，main 7896f6a71 也报这一条；
  除此之外没有错误。`tasks/worker` 的 `test/runtime` tsconfig 没有错误。
- ESLint 10.17.0（scripts 预设）通过：`tools/backup-restore`（3 个文件）、`links/tools`（3 个）、`tasks/tools`（11 个）；
  `links/worker/test/runtime/backup.test.ts` 与 `tasks/worker/test/runtime/backup-runner.test.ts` 的 ESLint 也通过。
  这些目录和两个工具都过了 Prettier 检查。
- `.github/scripts` 全套 unittest（uv 0.13.14、Python 3.14.7）跑了 859 项，10 项跳过，其余全部通过；跳过的不算通过。
  其中 test_shared_code、test_visibility、test_app_isolation、test_lint_coverage、test_rules_registry 也单独跑过，通过。
  `tools/handoff/handoff_check.py --repo .` 和 `.github/scripts/doc_links.py --repo .` 也通过。
- 没跑，不算通过，交给分支 CI：
  - 所有 Bazel 目标，包括 `//tools/backup-restore:check`、`//links/tools:check`、`//tasks/tools:check`；
  - 用真 wrangler 和 Miniflare 跑的 workerd 测试：`tasks/worker/test/runtime/backup-runner.test.ts` 和
    `links/worker/test/runtime/backup.test.ts`；
  - ops-golden、`contracts/ops-v1` validate、bundle 预算、CPU 测试和发布探针：本分支没碰 Worker 源码、ops 和发布路径，
    这些检查读的东西都没变。

## 上线后检查

- 不发布任何 Worker 或镜像。`tools/backup-restore` 和两个应用的 `tools/` 只在检查与测试的闭包里，不在任何 `:release`
  闭包里；`//tools/cloud-release:worker_recipe` 没变，不需要 `Release-All`。合并后看 main 的 `CI gate` 通过即可。
- 恢复演练由 Storage 跑，不用这些工具，行为不变。下次 owner 按 `links/docs/backup.md` 或 `tasks/docs/backup.md`
  手动恢复时，命令和输出与以前相同，不需要单独验收。

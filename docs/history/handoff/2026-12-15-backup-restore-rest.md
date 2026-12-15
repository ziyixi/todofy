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
- 工具包自己的测试新增一项：`appDirectory`；`d1Commands` 的两个命令名和顺序；通过假 wrangler 只取本应用 manifest 段的
  part，文件只有属主可读写；拒绝不合前缀的 `--backup` 和越出备份的 part key；`config` 缺参数时报错，写出的文件与
  `restoreConfig` 一致、权限 600。
- 文档：`tools/backup-restore/README.md` 写明 `d1Commands`；kit 和两个工具的文件头注释同步。
  `links/docs/backup.md`、`tasks/docs/backup.md` 只写命令的行为，行为没变，所以没改。
  架构文档、SPEC 和合同都没有提到这段代码。
- 台账 `.github/scripts/shared_code_baseline.json` 手改，只降这次下降的两项：source 的 links 164→120、tasks 129→107。
  其他 owner 的计数没变，条目也没动。

## 实测证据

- SHARED-CODE，`python3.14 .github/scripts/test_shared_code.py`，同一 base（main 9d69895a8）：
  - base：`source: 1934 lines in copied stretches (baseline 2062)`，`test: 4133 lines in copied stretches (baseline 4250)`，
    `largest owner pairs: mailsort+watch 1798, mailsort+recall 1127, recall+watch 811, links+watch 604, links+mailsort 590, links+recall 532, dashboard+storage 434, links+model-router 403`
  - 本分支：`source: 1862 lines in copied stretches (baseline 1996)`，`test: 4133 lines in copied stretches (baseline 4250)`，
    最大的 owner 对与 base 相同。
  - 两边逐个 owner 比较，只有 source 的 links（156→120）和 tasks（143→107）变了。`tools/backup-restore` 仍是 0，
    没有 owner 超过台账。links 与 tasks 测试之间还有 10 行相同，是 node 内置模块的 import，按要求没改测试。
- 命令行为对比：同一组参数分别跑 base 和本分支的两个工具，输出与退出码逐字相同。参数覆盖：缺命令、未知命令、`config`
  各种缺参、输出在仓库内、坏 id、正常写出、重复写出，以及 `download` 缺 `--out`、目录在仓库内、坏 bucket、坏前缀、
  wrangler 失败、`sql`/`verify` 缺 `--in`。两边 `config` 写出的文件相同，权限都是 600。
- `node --test`（Node 26.9.0）结果：
  - `links/tools/test/backup-restore.test.mjs` 10 项通过；
  - `tasks/tools/test/backup-restore.test.mjs` 19 项通过；
  - `tools/backup-restore/test/restore-kit.test.mts` 8 项通过（含新增 1 项），用 tsx 跑也是 8 项通过。
- macOS 上 `/var` 是 `/private/var` 的软链接，工具包原有的 wrangler 一项在默认 TMPDIR 下会失败，未改的 base 也一样。
  把 TMPDIR 设成真实路径后全部通过。CI 在 Linux 上跑，没有这个问题。
- `tsc --noEmit` 用 `:types` 的选项检查 kit，通过；用 `:restore_types` 的选项检查 links 工具，通过；用 Worker 的严格选项
  （含 exactOptionalPropertyTypes、noUnusedLocals、verbatimModuleSyntax）检查两个工具，也通过。
- `links/worker` 的 `test/runtime` tsconfig 在 Bazel 外报一条 kit 原有的 `TextDecoder` 类型错误，未改的 base 也报这一条；
  除此之外没有新错误。
- 这些目录的 ESLint（scripts 预设）通过：`tools/backup-restore`、`links/tools`、`tasks/tools`；
  `links/worker/test/runtime/backup.test.ts` 与 `tasks/worker/test/runtime/backup-runner.test.ts` 的 ESLint 也通过。
  改过的文件都过了 Prettier 检查。
- `.github/scripts` 全套 unittest（uv 0.13.14、Python 3.14.7）跑了 849 项，10 项跳过，其余全部通过；跳过的不算通过。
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

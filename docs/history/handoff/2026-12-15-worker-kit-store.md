# worker-kit 收下 Status 响应帮手与计量 DO 存储基类

Branch: claude/project-thread-299qaa-worker-kit-store
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: worker-kit, mailsort, watch, recall

## 已完成

- 三个用 worker-kit 前门的应用（Mailsort、Watch、Recall）里逐词相同的两段代码移进 `packages/worker-kit`，应用只改成
  调用包：
  - `@ziyixi/worker-kit/status`（`src/status.ts`）：`statusResponses(domain, reasons)` 返回应用的 `localize`（从应用自己的
    原因表取 zh-CN LocalizedMessage，应用照旧交给转码器）和 `errorResponse`（Worker 自己拒绝时的 google.rpc.Status 响应：
    ErrorInfo 的 domain、请求 ID、LocalizedMessage，`no-store`、`nosniff`，错误自带的 Allow、Retry-After，HEAD 无正文）。
    三个应用的 `reasons.ts` 各删掉两段函数，改成一行 `export const { localize, errorResponse } = statusResponses(...)`；
    原因表、错误码和中文文案仍在应用里。
  - `@ziyixi/worker-kit/store`（`src/store.ts`）：基类 `MeteredStore`，三个应用的 `Store` 改为继承它。它持有行计量
    （`all`、`one`、`run`、`count` 的每条语句跑完后把游标的读写行数记进 meter；`takeMeter`、`addMeter`）、`meta` 键值表
    （`getMeta`、`setMeta`、`deleteMeta`）、meta 里 `recent_errors` 的最近错误码（`errors`、`pushError`）和 AIP-155 请求日志
    `requests`（`request`、`putRequest`）。请求日志的列名由应用给出：Mailsort、Watch 用默认的 `rpc`、`response`、`at`，
    查询与写入的 SQL 文本都与原来逐字相同。Recall 传 `method`、`answer`、`time_ms`：写入的 SQL 文本与原来逐字相同；
    读出的 SELECT 改成给列起别名，原来是 `SELECT method, resource, answer FROM requests WHERE request_id = ? AND time_ms > ?`，
    现在是 `SELECT method AS rpc, resource, answer AS response FROM requests WHERE request_id = ? AND time_ms > ?`。命中的
    行、存的列和表结构都不变，变的只是 SQL 文本和结果行的字段名，所以 `recall/worker/src/api.ts` 的调用处从 `.method`、
    `.answer` 改成读 `.rpc`、`.response`（这是唯一一处调用方改动）。
    Recall 另把每条语句的行数记进当天用量：原来写在它自己的 `exec` 里，现在覆盖基类的 `counted` 钩子，先调基类再加自己的
    三个计数。Watch 没有最近错误码，照旧不用。
  - 两个入口都不加载前门和 edge-auth，所以只用存储或原因表的单元测试不必多连 edge-auth。
- 不动：schema 与迁移、各表、保留期（含删旧请求行）、备份与恢复、`ids`、`auth`、`http`、`applyRetention`（计划第 5 节）。
- 应用测试一行没改（连 import 也没改）。各模块的导出面不变：三个 `store.ts` 照旧导出 `Store` 与 `RowMeter`（后者改为转导出
  包里的同名类型）；原来导出 `Value` 的 Mailsort 与 Recall 把包的 `SqlValue` 以 `Value` 之名转导出（评审发现 Recall 先前
  漏了这一条，已补上）；Watch 的 `Value` 原本就不导出，现在仍只在模块内以别名导入；三个 `reasons.ts` 照旧导出 `localize`
  与 `errorResponse`。
- 包的新测试：`packages/worker-kit/test/store.test.ts`（Node 自带 SQLite 上的计量、子类计数钩子、meta、最近错误码、两种列名
  的请求日志与过期）和 `status.test.ts`（合成原因表的 localize 与 Status 响应），登记进 `//packages/worker-kit/test:unit_tests`。
- BUILD：三个应用 `store` 与 `reasons` 目标的 deps 加 `//packages/worker-kit:lib`；运行时 import 链会加载它们的单元测试
  （Mailsort 6 个、Watch 6 个、Recall 7 个，按 import 图逐个核过，类型导入不算）在 data 里加 worker-kit 的链接。workerd
  测试的 `runtime_helpers` 早已带这条链接。
- 文档：`packages/worker-kit/README.md`（职责、留在应用的部分、使用者、检查）、`package.json`（描述与两个子路径 exports）、
  `src/index.ts` 注释、`docs/architecture.md` 的 packages 一行、`packages/edge-auth/SPEC.md` §5.4、三个应用的 design 文档里
  存储那一段；Recall design §5.1 同一句里的 schema 版本更正为 7（`SCHEMA_VERSION` 早已是 7），版本列表补上 7 加的运维
  运行台账 `op_runs`。
- 合并了 `origin/main`（merge 提交，不 rebase；main 期间换了 ESLint 10、TypeScript 7 类型检查、ops-kit 的 `opsCall`、
  `tools/worker-test` 的共享测试工具和 Tasks 界面改动），没有冲突，本分支的改动不需随之修改。
- SHARED-CODE 台账：合并后跑登记的写入命令 `python3 .github/scripts/test_shared_code.py --write-baseline`，它把每个 owner
  降到条目与今天计数中较小的一个，从不升高或新增。本分支降的三个源码条目（main 上 mailsort 426、watch 393、recall 210，
  降到 274、294、103）之外，main 自己的改动已让这些条目高于实测，一并降下：源码 links 164→156、mail-hero 87→74、
  `packages/backup-kit` 11→9、`packages/worker-kit` 6→4、proto 30→20、storage 49→47，`packages/ui-dom` 计数为 0 而移除；
  测试 model-router 161→150、storage 307→292。每个条目都不高于 main 的。

## 实测证据

- SHARED-CODE，同一 base `origin/main` 87e2c53fe，`python3.14 .github/scripts/test_shared_code.py`。改前（main 本身）：

  ```text
  source: 1934 lines in copied stretches (baseline 2062)
  test: 2863 lines in copied stretches (baseline 2869)
  largest owner pairs: mailsort+watch 1424, mailsort+recall 551, dashboard+storage 434, recall+watch 425,
    links+model-router 403, links+tasks 318, links+mailsort 274, links+watch 252
  ```

  改后（本分支合并 main 并降低台账后）：

  ```text
  source: 1714 lines in copied stretches (baseline 1659)
  test: 2863 lines in copied stretches (baseline 2843)
  largest owner pairs: mailsort+watch 1308, dashboard+storage 434, mailsort+recall 408, links+model-router 403,
    recall+watch 353, links+tasks 318, links+mailsort 274, links+watch 252
  ```

  （owner pairs 一行原样是一行，这里折行。）按 owner 的计数在同一 base 上逐个比过：只有源码 mailsort 362→274、
  watch 353→294、recall 176→103 变了，其余 owner（含 `packages/worker-kit` 的 4）和所有测试计数相同，worker-kit 的新测试
  不算副本。三个应用的 `store.ts` 不再出现在任何副本里；`reasons.ts` 余下的是各自原因表里相同的通用原因。
- 本机（macOS，Node 26.9，合并后 `pnpm install --frozen-lockfile --prefer-offline --ignore-scripts`；类型检查用 TypeScript
  7.0.2 的 `tsc`，lint 用 ESLint 10.17，Prettier 3.10.2；proto 的 TypeScript 与 wire 类型是先前用锁定的 buf 和
  `proto/tools/gen_wire_ts.py` 在本机生成的，git 忽略，未提交），在合并后的分支上跑：
  - worker-kit：tsc、ESLint、Prettier 通过，vitest 3 个文件 18 项通过。
  - 三个应用：worker 与 `test/runtime`、`test/smoke` 的 tsconfig 的 tsc 无错误；worker 目录全量 ESLint 通过；本分支改动的
    TS、JSON 文件 Prettier 通过。
  - 单元测试（vitest，Node）：Mailsort 234 项、Watch 164 项、Recall 185 项通过，与上一轮在旧 base 上改前改后的数目相同
    （这一轮没在 main 本身上重跑）。Mailsort 与 Watch 的 `retention-contract.test.ts` 因本机没有 Lean 构建的 `cases.json`
    而加载失败（要 Bazel），不算通过。
  - workerd 测试（vitest + Miniflare，含行预算、`cpu.test.ts` 的 CPU 计量、ops、备份与恢复）：Mailsort 147 项、Watch 175 项、
    Recall 129 项通过，数目同上；Mailsort 的 `lifecycle-contract.test.ts` 同样因缺 Lean 用例失败 1 项。
  - `contracts/ops-v1/validate.test.mjs` 3 项通过；三个应用的 ops-golden 单元测试在上面的单元测试里通过。
  - `.github/scripts`（`uv run --locked --only-group ci`）：`test_shared_code`（9 项）、`test_release_probes`（68 项，Watch
    没有 D1 的一项按设计跳过）、`test_app_isolation`、`test_audit_sources`、`test_dependency_workspaces`、
    `test_doc_references`、`test_lint_coverage`、`test_rules_registry`、`test_tsconfig_strictness`、`test_visibility` 通过；
    `tools/handoff/handoff_check.py --repo .` 与 `.github/scripts/doc_links.py --repo .` 无问题。
  - 打包体积：没跑 wrangler；用锁定的 esbuild 直接打包三个 Worker 估算，约 0.67 MB（Mailsort）、1.33 MB（Watch，按 node
    平台打包，偏大）、0.52 MB（Recall），远低于共享上限 16 MiB；每个包里 `MeteredStore` 与 `statusResponses` 各一份。
- 没有跑 Bazel（本分支的约束）：新增的 vitest 目标、BUILD 里加的 deps 与链接、`bundle_size` 守卫、发布探针与 audit 分片的
  Bazel 入口、Lean 导出的合同用例都交给分支 CI。

## 上线后检查

- 合并后 main 的 CI 发布 worker-kit 的三个使用者：Mailsort、Watch、Recall 的 Worker（各自的发布 job 当场核验）。共享 Worker
  发布配方 `//tools/cloud-release:worker_recipe` 没改，不需要 `Release-All`；不发布镜像或私有版本。
- 没有要 owner 或自然运行核销的事项，不建 follow-up 文件。

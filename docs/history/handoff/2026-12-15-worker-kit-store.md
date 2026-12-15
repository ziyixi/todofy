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
    SQL 文本与原来逐字相同；Recall 传 `method`、`answer`、`time_ms`，读出时别名成 `rpc`、`response`，所以
    `recall/worker/src/api.ts` 的调用处从 `.method`、`.answer` 改成 `.rpc`、`.response`（这是唯一一处调用方改动）。
    Recall 另把每条语句的行数记进当天用量：原来写在它自己的 `exec` 里，现在覆盖基类的 `counted` 钩子，先调基类再加自己的
    三个计数。Watch 没有最近错误码，照旧不用。
  - 两个入口都不加载前门和 edge-auth，所以只用存储或原因表的单元测试不必多连 edge-auth。
- 不动：schema 与迁移、各表、保留期（含删旧请求行）、备份与恢复、`ids`、`auth`、`http`、`applyRetention`（计划第 5 节）。
- 应用测试一行没改（连 import 也没改：`Store`、`RowMeter`、`Value`、`localize`、`errorResponse` 仍从原来的模块导出）。
- 包的新测试：`packages/worker-kit/test/store.test.ts`（Node 自带 SQLite 上的计量、子类计数钩子、meta、最近错误码、两种列名
  的请求日志与过期）和 `status.test.ts`（合成原因表的 localize 与 Status 响应），登记进 `//packages/worker-kit/test:unit_tests`。
- BUILD：三个应用 `store` 与 `reasons` 目标的 deps 加 `//packages/worker-kit:lib`；运行时 import 链会加载它们的单元测试
  （Mailsort 6 个、Watch 6 个、Recall 7 个，按 import 图逐个核过，类型导入不算）在 data 里加 worker-kit 的链接。workerd
  测试的 `runtime_helpers` 早已带这条链接。
- 文档：`packages/worker-kit/README.md`（职责、留在应用的部分、使用者、检查）、`package.json`（描述与两个子路径 exports）、
  `src/index.ts` 注释、`docs/architecture.md` 的 packages 一行、`packages/edge-auth/SPEC.md` §5.4、三个应用的 design 文档里
  存储那一段。
- SHARED-CODE 台账只降这三个计数下降的 owner（源码 mailsort 426→274、watch 393→294、recall 210→103），手改，其余条目不动。

## 实测证据

- SHARED-CODE，同一 base `9d69895a8`，`python3.14 .github/scripts/test_shared_code.py`。改前：

  ```text
  source: 1934 lines in copied stretches (baseline 2062)
  test: 4133 lines in copied stretches (baseline 4250)
  largest owner pairs: mailsort+watch 1798, mailsort+recall 1127, recall+watch 811, links+watch 604,
    links+mailsort 590, links+recall 532, dashboard+storage 434, links+model-router 403
  ```

  改后（台账降低之前；降低之后第一行的 baseline 是 1704，其余相同）：

  ```text
  source: 1714 lines in copied stretches (baseline 2062)
  test: 4133 lines in copied stretches (baseline 4250)
  largest owner pairs: mailsort+watch 1682, mailsort+recall 984, recall+watch 739, links+watch 604,
    links+mailsort 590, links+recall 532, dashboard+storage 434, links+model-router 403
  ```

  （owner pairs 一行原样是一行，这里折行。）按 owner：源码 mailsort 362→274、watch 353→294、recall 176→103，
  `packages/worker-kit` 仍为 4；测试各 owner 不变，worker-kit 的新测试不算副本。三个应用的 `store.ts` 不再出现在任何副本里；
  `reasons.ts` 余下的是各自原因表里相同的通用原因。
- 本机（macOS，Node 26.9，`pnpm install --frozen-lockfile --prefer-offline --ignore-scripts`；proto 的 TypeScript 与 wire
  类型用锁定的 buf 和 `proto/tools/gen_wire_ts.py` 在本机生成，git 忽略，未提交），改前改后在同一工作树上跑：
  - worker-kit：tsc、ESLint、Prettier 通过，vitest 3 个文件 18 项通过。
  - 三个应用：worker 与 `test/runtime`、`test/smoke` 的 tsconfig 的 tsc 无错误；`src`、`test` 全量 ESLint 通过；改动的
    TS 文件 Prettier 通过。
  - 单元测试（vitest，Node）：Mailsort 234 项、Watch 164 项、Recall 185 项通过，与改前相同。Mailsort 与 Watch 的
    `retention-contract.test.ts` 改前改后都因本机没有 Lean 构建的 `cases.json` 而加载失败（要 Bazel），不算通过。
  - workerd 测试（vitest + Miniflare，含行预算、`cpu.test.ts` 的 CPU 计量、ops、备份与恢复）：Mailsort 147 项、Watch 175 项、
    Recall 129 项通过，与改前相同；Mailsort 的 `lifecycle-contract.test.ts` 改前改后同样因缺 Lean 用例失败 1 项。
  - `contracts/ops-v1/validate.test.mjs` 3 项通过；三个应用的 ops-golden 单元测试在上面的单元测试里通过。
  - `.github/scripts`：`test_shared_code`（9 项）、`test_release_probes`（68 项，Watch 没有 D1 的一项按设计跳过）、
    `test_app_isolation`、`test_audit_sources`、`test_dependency_workspaces`、`test_doc_references`、`test_lint_coverage`、
    `test_rules_registry`、`test_tsconfig_strictness`、`test_visibility` 通过；`tools/handoff/handoff_check.py --repo .`
    与 `doc_links.py --repo .` 无问题。
  - 打包体积：没跑 wrangler；用锁定的 esbuild 直接打包三个 Worker 估算，约 0.67 MB（Mailsort）、1.46 MB（Watch，按 node
    平台打包，偏大）、0.52 MB（Recall），远低于共享上限 16 MiB；每个包里 `MeteredStore` 与 `statusResponses` 各一份。
- 没有跑 Bazel（本分支的约束）：新增的 vitest 目标、BUILD 里加的 deps 与链接、`bundle_size` 守卫、发布探针与 audit 分片的
  Bazel 入口、Lean 导出的合同用例都交给分支 CI。

## 上线后检查

- 合并后 main 的 CI 发布 worker-kit 的三个使用者：Mailsort、Watch、Recall 的 Worker（各自的发布 job 当场核验）。共享 Worker
  发布配方 `//tools/cloud-release:worker_recipe` 没改，不需要 `Release-All`；不发布镜像或私有版本。
- 没有要 owner 或自然运行核销的事项，不建 follow-up 文件。

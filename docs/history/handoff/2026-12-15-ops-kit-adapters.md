# ops-kit: backup_now host, run answers and status writer

Branch: claude/project-thread-299qaa-ops-kit-adapters
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: ops, mailsort, watch, recall, personal-mcp

## 已完成

- `packages/ops-kit` 新增三块共享代码，各应用改为调用它，删掉自己的副本：
  - `src/jobs.ts`：`BackupNowFacts`、`backupNowFactsRefusal(perUtcDay)`、`JobHost` 与 `jobOpHost`，即
    backup_now（及 Personal MCP 的 backup_verify）的宿主适配。Mailsort、Watch、Personal MCP 改用它；
    Mailsort 与 Watch 的 `OpRunStore` 直接继承 `OpLedger`，对外的 `run`、`read`、`finish` 不变。Mailsort 两个
    mode 操作的宿主仍是 `OpRunStore` 构造函数里原来的闭包（在 `super()` 之前），只有 backup_now 的宿主来自包。
  - `src/answers.ts`：runOp 与 getOpRun 在 `Ops` 入口的结果映射。抛出拒绝的对象用 `answerRunOp`、
    `answerGetOpRun`（Personal MCP、Tasks、Storage、Links、Recall、Model Router），二者建在 ops-kit 已有的
    `opsCall` 上；main 的 #732 已让 Storage 改用 ops-kit 的 `opsCall`，本分支在其上再把 Storage 的两段映射换成
    这两个函数，不另起一份。回答 `OpRunOutcome` 的对象在对象里用 `runOutcome`、`readOutcome`，在入口用
    `answerOutcome`（Mailsort、Watch；`OpRunOutcome` 类型也移进包里，应用的 state.ts 继续导出它）。
    `answerOutcome` 带上 main 给 Mailsort、Watch 的 `strict()` 加的 ESLint 10 `preserve-caught-error` 说明。
  - `src/status.ts`：`writeStatus(frame, read)` 写 status（信号排序与截断、健康度、读不出时的 down 状态），
    以及 `statusTime`、`statusSignal`、`bySeverity`、`uiUrl`；guard 存在三条 meta 行（`GUARD_KEYS`、
    `setGuardRows`、`activeShed`、`guardInForce`、`guardAnswer`、`normalGuard`）。shed 支持是参数
    `ShedRules | null`：Watch 传入它推迟的两项作业和合同的 36 小时上限，Mailsort 传 `null`（shed 一律
    `invalid_input`，guard 恒为 normal）。Mailsort、Watch、Recall 的 ops-status.ts 改用它。
- 没有移动：applyRetention、restore、ids、auth、http；Personal MCP 的 KV guard、Links 等其他应用的 status、
  Mail Hero 与 Todofy 的入口（经 HTTP 回答）。为不给 ops-kit 新增一条无法本地核验的 Bazel 依赖，36 小时上限
  仍由 Watch 从 `contracts/ops-v1/ops-v1.ts` 读出后作为参数传入。
- Links、Tasks、Watch 的 `ops` target 现在直接导入 ops-kit，BUILD 里补上 `//packages/ops-kit:lib`（原本经其他
  模块间接带入，闭包与发布范围不变）。
- 应用测试与 golden fixture 一处未改；ops-kit 新增三个测试文件并登记进 `//packages/ops-kit/test:unit_tests`。
- 文档：ops-kit README（内容、留在应用的部分、使用者、检查）、package.json 描述、
  `contracts/ops-v1/IMPLEMENTATION.md` §2.7。
- 合并 main 三次（最后一次到 24a45742d，含 #734 把 ops-kit 的 `opsError` 放宽到全部 ops-v1 代码）。三处冲突
  （Mailsort、Watch、Storage 的 `ops.ts`）里 main 只加了 ESLint 说明和 #732 的 `opsCall` 导入，保留本分支的版本。
- SHARED-CODE 台账用登记的写入命令（`test_shared_code.py --write-baseline`）在合并后重写，只降不升：本分支下降
  的 mailsort 426→278、watch 393→266、recall 210→163、personal-mcp 82→58；main 已减少但未记下的 links 164→156、
  mail-hero 87→74、storage 49→47、proto 30→20、packages/backup-kit 11→9、packages/worker-kit 6→4、
  packages/ui-dom 8→移除（source），model-router 161→150、storage 307→292（test）。实测高于条目的 owner 保持原条目。

## 行为差异

- getOpRun 的读取顺序：`answerGetOpRun` 先严格读 run id，再调用 `read`（由它建对象的 stub）。原来 Links 与
  Recall 也是先读 id；Storage、Model Router、Personal MCP、Tasks 写成 `stub.getOpRun(parseRunId(runId))`，先建
  stub 再读 id。六个应用原本就不是同一顺序，统一成任一顺序都会改变其中几个，所以保留先读 id。单一故障的回答
  不变；只有双重故障不同：建 stub 抛错且 run id 不合法时，这四个应用原来回答 `unavailable`，现在回答
  `invalid_input`。绑定存在时 `idFromName`/`get` 只建本地 stub、不发调用，不会抛错。

## 实测证据

SHARED-CODE 报告，在合并后的基点 origin/main 上测（7896f6a71 与 24a45742d 两次结果相同；main 用其自己的台账，
分支用重写后的台账）：

改动前（origin/main）：

```text
source: 1934 lines in copied stretches (baseline 2062)
test: 2863 lines in copied stretches (baseline 2869)
largest owner pairs: mailsort+watch 1424, mailsort+recall 551, dashboard+storage 434, recall+watch 425, links+model-router 403, links+tasks 318, links+mailsort 274, links+watch 252
```

改动后（分支）：

```text
source: 1726 lines in copied stretches (baseline 1671)
test: 2863 lines in copied stretches (baseline 2843)
largest owner pairs: mailsort+watch 1256, mailsort+recall 525, dashboard+storage 434, links+model-router 403, recall+watch 399, links+tasks 318, links+mailsort 274, links+watch 252
```

逐 owner（source）：mailsort 362→278、watch 353→266、recall 176→163、personal-mcp 82→58，其余不变；test 不变。

本地运行并通过（未运行 Bazel 检查目标）：

- ops-kit：vitest 6 个文件 48 个测试；TypeScript 7 `tsc -p tsconfig.json`；ESLint 10 `--max-warnings 0`；Prettier。
- 节点单测（`vitest run`）：mailsort 234、watch 164、personal-mcp 166、recall 185、links 58、tasks 130、
  storage 234、model-router 271 个测试全部通过（含各自的 ops-golden）。失败的只有需要 Bazel 生成
  `cases.json` 的合同文件（各应用的 retention-contract，model-router 的 budget 与 runtime-budget-contract）。
- workerd 运行时测试（Miniflare，本地、无网络）：mailsort ops 与 cpu；watch ops、cpu、backup；recall
  ops-catalog 与 cpu；personal-mcp ops 与 backup；links、tasks 的 ops-catalog 与 cpu；storage ops 与 cpu。
- 八个 worker 的 `tsc`（含测试与运行时配置）与 ESLint；dashboard、mail-hero、todofy worker 与 gateway 的 `tsc`。
- `node --test contracts/ops-v1/validate.test.mjs`；uv 锁定环境下的 `test_shared_code`、`test_app_isolation`、
  `test_visibility`、`test_lint_coverage`、`test_rules_registry`、`test_service_catalog`、`test_release_probes`、
  `test_doc_references`；`tools/handoff` 的检查与 `doc_links.py`。
- esbuild 打包体量（与运行时测试同样不压缩，仅作比较；守卫是每个 Worker 16 MiB），origin/main 7896f6a71→分支
  （#734 只改类型，合并后分支体量逐字节不变）：
  mailsort 668,434→670,132、watch 1,318,610→1,319,195、recall 516,751→517,630、personal-mcp
  2,034,829→2,035,048、links 377,723→377,968、tasks 806,157→806,381、storage 671,092→671,314、
  model-router 1,666,972→1,667,194 字节。

未运行：Bazel 检查目标（`//packages/ops-kit:check` 及各应用 `:check`、bundle_size 与发布探针的 Bazel 目标），
交给分支 CI。

## 上线后检查

- ops-kit 的 src 变更会发布它的全部 12 个使用者（personal-mcp、tasks、mailsort、model-router、storage、recall、
  Home、links、watch、mail-hero、todofy worker 与 gateway）；`//tools/cloud-release:worker_recipe` 未变，
  不需要 `Release-All`。各 Worker 由 CI 发布 job 当场核验。
- 没有跟进文件：status 与 runOp/getOpRun 的答复由 ops-golden 逐字节核对、backup_now 由单测与运行时测试核对，
  发布由各发布 job 核验，Worker 配置由每次合并后照常的每日对账比对，status 读不出或报 down 时 Home 的巡检自己开
  事项（`status_unavailable`、`app_down`）。之前的跟进的 Check 只能证明对账成功，证明不了它写的「Home 看到的
  status 不变、backup_now 照常回答」，又没有可交给 owner 的最小动作，故删除。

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
    Mailsort 与 Watch 的 `OpRunStore` 直接继承 `OpLedger`，对外的 `run`、`read`、`finish` 不变。
  - `src/answers.ts`：runOp 与 getOpRun 在 `Ops` 入口的结果映射。抛出拒绝的对象用 `answerRunOp`、
    `answerGetOpRun`（Personal MCP、Tasks、Storage、Links、Recall、Model Router；Storage 删掉自己那份
    `opsCall`）；回答 `OpRunOutcome` 的对象在对象里用 `runOutcome`、`readOutcome`，在入口用 `answerOutcome`
    （Mailsort、Watch；`OpRunOutcome` 类型也移进包里，应用的 state.ts 继续导出它）。
  - `src/status.ts`：`writeStatus(frame, read)` 写 status（信号排序与截断、健康度、读不出时的 down 状态），
    以及 `statusTime`、`statusSignal`、`bySeverity`、`uiUrl`；guard 存在三条 meta 行（`GUARD_KEYS`、
    `setGuardRows`、`activeShed`、`guardInForce`、`guardAnswer`、`normalGuard`）。shed 支持是参数
    `ShedRules | null`：Watch 传入它推迟的两项作业和合同的 36 小时上限，Mailsort 传 `null`（shed 一律
    `invalid_input`，guard 恒为 normal）。Mailsort、Watch、Recall 的 ops-status.ts 改用它。
- 没有移动：applyRetention、restore、ids、auth、http；Personal MCP 的 KV guard、Links 等其他应用的 status、
  Mail Hero 与 Todofy 的入口（经 HTTP 回答）。为不给 ops-kit 新增一条无法本地核验的 Bazel 依赖，36 小时上限
  仍由 Watch 从 `contracts/ops-v1/ops-v1.ts` 读出后作为参数传入。
- 应用测试与 golden fixture 一处未改；ops-kit 新增三个测试文件并登记进 `//packages/ops-kit/test:unit_tests`。
- 文档：ops-kit README（内容、留在应用的部分、使用者、检查）、package.json 描述、
  `contracts/ops-v1/IMPLEMENTATION.md` §2.7。
- SHARED-CODE 台账只为本次下降的四个 owner 手工下调：mailsort 426→278、watch 393→266、recall 210→163、
  personal-mcp 82→58（source）。ops-kit 没有 source 条目，改动后计数为 0；test 计数不变。

## 实测证据

同一基点 9d69895a8 上，`python3.14 .github/scripts/test_shared_code.py`：

改动前：

```text
source: 1934 lines in copied stretches (baseline 2062)
test: 4133 lines in copied stretches (baseline 4250)
largest owner pairs: mailsort+watch 1798, mailsort+recall 1127, recall+watch 811, links+watch 604, links+mailsort 590, links+recall 532, dashboard+storage 434, links+model-router 403
```

改动后（台账下调后）：

```text
source: 1726 lines in copied stretches (baseline 1716)
test: 4133 lines in copied stretches (baseline 4250)
largest owner pairs: mailsort+watch 1630, mailsort+recall 1101, recall+watch 785, links+watch 604, links+mailsort 590, links+recall 532, dashboard+storage 434, links+model-router 403
```

逐 owner（source）：mailsort 362→278、watch 353→266、recall 176→163、personal-mcp 82→58，其余不变。

本地运行并通过（未经 Bazel）：

- ops-kit：vitest 6 个文件 48 个测试；`tsc -p tsconfig.json`；ESLint `--max-warnings 0`；Prettier。
- 节点单测（`vitest run`）：mailsort 234、watch 164、personal-mcp 166、recall 185、links 58、tasks 130、
  storage 234、model-router 271 个测试全部通过（含各自的 ops-golden）。失败的只有需要 Bazel 生成
  `cases.json` 的合同文件（各应用的 retention-contract，model-router 的 budget 与 runtime-budget-contract），
  基点上同样失败。
- workerd 运行时测试（Miniflare，本地、无网络）：mailsort ops 与 cpu；watch ops、cpu、backup；recall
  ops-catalog 与 cpu；personal-mcp ops 与 backup；links、tasks 的 ops-catalog 与 cpu；storage ops 与 cpu。
- 各 worker 的 `tsc`（含 mailsort、watch 的 test/runtime）与 ESLint；dashboard、mail-hero、todofy 的 `tsc`。
- `node --test contracts/ops-v1/validate.test.mjs`；uv 锁定环境下的 `test_shared_code`、`test_app_isolation`、
  `test_service_catalog`、`test_release_probes`、`test_visibility`、`test_doc_references`。
- esbuild 打包体量（与 wrangler 同样不压缩，仅作比较；守卫是每个 Worker 16 MiB）：mailsort 668,622→670,225、
  watch 1,324,541→1,325,108、recall 516,797→517,664、personal-mcp 2,032,840→2,033,047、links 377,571→377,810、
  tasks 805,897→806,115、storage 614,305→614,378、model-router 1,664,142→1,664,358 字节。

未运行：Bazel（`//packages/ops-kit:check` 及各应用 `:check`、bundle_size 与发布探针的 Bazel 目标）。

## 上线后检查

- ops-kit 的 src 变更会发布它的全部 12 个使用者（personal-mcp、tasks、mailsort、model-router、storage、recall、
  Home、links、watch、mail-hero、todofy worker 与 gateway）；`//tools/cloud-release:worker_recipe` 未变，
  不需要 `Release-All`。各 Worker 由 CI 发布 job 当场核验。
- 合并后的跟进在 `handoff/ops-kit-adapters-acceptance.md`：每日对账在 main 上成功一次。

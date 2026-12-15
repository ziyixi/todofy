# Worker test tools move into tools/

Branch: claude/project-thread-299qaa-test-tools
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: tools, ci

## 已完成

- 合成 Access 签发方：7 份只差一行注释的 `jwt.ts`（dashboard、links、mailsort、newsletter-console、recall、watch 的
  `worker/test/jwt.ts`，与 `todofy/gateway/test/runtime/jwt.ts`）合成 `tools/worker-test/jwt.mts`，放进已有的
  `:lib`、`:types`（不加 target，可见性台账 4/4 不变）。14 个测试文件只改 import 行；BUILD 里 `:jwt.ts` 换成
  `//tools/worker-test:lib`，`types_srcs` 去掉它；Todofy gateway 的 `runtime_helpers` 依赖 `:lib`，其 `runtime_types`
  与 lint 读 `:types`。新增 `tools/worker-test/test/jwt.test.mts`（并入 `worker-test_test`）。
- 部署包装测试：`tools/cloud-config/tests/deploy-vars-cases.mjs` 收录各应用相同的断言（输入标记、构建提交、
  owner 密钥文件、已提交资源守卫、拒绝的命令、命令行端到端、仅 owner 机器写入的密钥），dashboard、links、mailsort、
  recall、watch 的 `deploy/test/deploy-vars.test.mjs` 以各自参数调用，应用独有的断言留在原处（mailsort 的 MODE 与
  退役模型连接、Home 的开关与其余密钥、links 已提交的真实 id）。`worker-deploy.mjs` 与各 `deploy-vars.mjs` 未改。
- 已提交配置测试：`wrangler-config-cases.mjs` 收录顶层键、observability、入口与 assets、公开 vars、开发配置与
  开发设置、workerd 兼容日期；dashboard、fleet、links（保留自己的后备 TOML 读取）、mailsort、newsletter-console、
  recall、watch 采用。mail-hero 结构不同，未动。
- 两个 cases 文件是 `//tools/cloud-config/tests:app_cases`，可见性只列采用它的 7 个应用的 `deploy` 包，只在这些
  部署测试的 data 里。Kelvin 符号用 `\u212A` 转义写出，不会被当成普通大写 K 改掉。
- cases 取各应用原断言的并集，部分应用因此多了检查（owner 值的 Kelvin 符号、前导空格、换行、9 个与超长别名，
  `BUILD_SOURCE_SHA`，`-e`、`versions deploy`、`d1` 命令，exec 的 `--keep-vars` 拒绝与密钥文件内容，vars 必须有
  真实 AUD；mailsort 与 recall 的 deploy-vars 命令和守卫用例也因此要求已提交的配置带 `ACCESS_AUDIENCE` 行，
  这两个应用现在都已提交真实 AUD）。放宽两处：mailsort 的 `owner_machine_secrets` 由整行比对改为集合比对（同 recall）；fleet 与
  newsletter-console 的兼容日期正则也认 `COMPATIBILITY_DATE`。
- Newsletter 控制台的 `worker/test:test_support` 原来只收 `jwt.ts`，移走后两个 glob 都为空，Bazel 拒绝加载这个包。
  `tools/bazel/worker.bzl` 的 `worker_package` 为每个 Worker 引用这个目标，所以它保留，两个 glob 改为 `allow_empty`；
  三个运行时测试对这个空目标的引用删掉。
- `.github/scripts/shared_code_baseline.json` 只下调计数下降的 9 个 owner 的 test 台账（见下表）。
- 文档：`tools/worker-test/README.md`、`tools/cloud-config/README.md`、`docs/bazel.md`，及
  `worker-deploy.test.mjs` 的文件头注释。
- 重复的 web UI no-external 测试未移：它在各 UI 的 `src/test` 下，而 `src/test:application_sources_srcs` 经
  `src:application_sources_srcs` 进入 `web_package` 的 vite bundle 输入，改它会让 Home、Links、Mailsort、
  Newsletter console、Recall、Watch 六个 Worker 发布（产物不变）。已列入超出范围的建议。

## 实测证据

SHARED-CODE 报告（`python3.14 .github/scripts/test_shared_code.py`，同一基点 d51005b51）：

- 前：`source: 1934 lines in copied stretches (baseline 2062)`；
  `test: 4133 lines in copied stretches (baseline 4250)`；
  `largest owner pairs: mailsort+watch 1798, mailsort+recall 1127, recall+watch 811, links+watch 604, links+mailsort 590, links+recall 532, dashboard+storage 434, links+model-router 403`
- 后：`source: 1934 lines in copied stretches (baseline 2062)`；
  `test: 2863 lines in copied stretches (baseline 2869)`；
  `largest owner pairs: mailsort+watch 1424, mailsort+recall 551, dashboard+storage 434, recall+watch 425, links+model-router 403, links+tasks 318, links+mailsort 274, links+watch 252`

| owner (test)       | 前  | 后  | 台账 前→后 |
| ------------------ | --- | --- | ---------- |
| dashboard          | 415 | 286 | 450→286    |
| fleet              | 81  | 42  | 86→42      |
| links              | 528 | 351 | 537→351    |
| mail-hero          | 9   | 5   | 30→5       |
| mailsort           | 856 | 568 | 866→568    |
| newsletter-console | 136 | 58  | 129→58     |
| recall             | 516 | 225 | 526→225    |
| todofy             | 57  | 9   | 73→9       |
| watch              | 716 | 500 | 728→500    |

其余 owner 与 source 计数不变；tools/ 下没有 owner 出现。

本地运行（未跑 Bazel；除下面说明的一处 `tsc` 报错外都通过）：

- `node --test`（tsx）：`tools/worker-test/test/*.test.mts`；dashboard、links、mailsort、recall、watch、fleet、
  newsletter-console 的 `deploy-vars` 与 `wrangler-config` 测试。
- vitest：dashboard 与 newsletter-console 的单元测试（`http`、`wire-conformance`）；workerd 运行时测试 dashboard
  `api`、links `access`、newsletter-console `http`/`ops`、recall `api`，以及 links、mailsort、newsletter-console、
  recall、watch、todofy gateway 的 `cpu`。本地 vitest 用另一份同基点检出生成的 proto TS（gitignored，未提交）。
- `tsc --noEmit`：各改动 Worker 的单元与运行时 tsconfig、todofy gateway 两份、以 `:types` 的设置检查
  `tools/worker-test`。links 运行时 tsconfig 在本地报 `tools/backup-restore/restore-kit.mts` 的 TextDecoder 类型错，
  本分支没有改这个文件，也没有改引用它的测试；没有在基点上复跑确认。
- ESLint（各目录自己的配置）与 `prettier --check` 覆盖改动文件；`test_shared_code`、`test_visibility`、
  `test_app_isolation`、`test_wrangler_configs`（借用同基点检出的 PyYAML）、`test_lint_coverage`、
  `test_doc_references`、`test_audit_sources`、`test_tsconfig_strictness`、`test_rules_registry`、handoff 与文档检查。
- 未在本地运行：任何 Bazel 目标（`//tools/worker-test:check`、各 `:check`、typecheck 与 lint 测试）；由分支 CI 跑。

## 上线后检查

- 合并不发布：发布 facade 与 Worker 产物都不依赖 `tools/worker-test`、`tools/cloud-config/tests` 或改动的
  `worker/test`、`deploy/test` 目标；`//tools/cloud-release:worker_recipe` 未改，不需要 `Release-All: true`。
  核对 main 上同 SHA 的 `CI gate` 为绿，且 Changes 没有选中任何发布。

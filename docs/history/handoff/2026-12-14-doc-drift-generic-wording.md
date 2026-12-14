# 文档漂移与公开侧泛称小修

Branch: claude/project-thread-299qaa-doc-drift
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: docs, storage, platform, todofy

## 已完成

- `platform/k3s/newsletter/services-tunnel.yaml` 的注释不再说镜像版本与 `platform/versions.json` 对齐。实际是两件事：
  数据面隧道镜像的 tag 与 digest 由 Renovate 单独移动（`.github/renovate.json` 的 "Data-plane cloudflared image" 组），
  主机 connector 的钉版在 `platform/versions.json`，走每周升级（`docs/dependency-upgrades.md`），两者版本可以不同。
  只改注释，Deployment 对象不变。
- 去掉“todofy-core 是 Python”的过时说法（core 现在是 TypeScript 的 Durable Object）：
  - 文档：`README.en.md` 应用表 todofy 一行改为 “TS gateway + TS Durable Object core”；
    `mail-hero/docs/todofy-integration.md` 改为网关把请求交给 TypeScript core；
    `contracts/mail-received-v1/mail-received-v1.md` 改为 Todofy 用生成的 TypeScript 消息和 wire 编解码器读取，
    “非空白”一条说明字符集是 `str.strip()` 的、由 IDL 写出并由 Todofy 按 IDL 检查。只改说明文字：合同目录里被测试读取的
    只有 JSON（Schema 与 fixture），冻结字节不变。
  - 测试注释与 docstring：`.github/scripts/test_wrangler_configs.py`、`tools/service-catalog/tests/test_catalog.py`、
    `proto/test/cross-language.test.ts`（文件头与解释器说明）、`todofy/gateway/test/helpers.ts`、
    `todofy/gateway/test/hooks.test.ts`、`todofy/gateway/test/runtime/harness.ts`、
    `todofy/tests/runtime/test_second_copy.py`（指向 `worker/src/runtime/second-copy.ts` 与
    `packages/backup-copy/test/copy.test.ts`，原先指向的两个 Python 文件已不存在）、
    `todofy/tests/unit/test_mail_received_schema_legacy.py`。
  - `tools/service-catalog/catalog.py` 里同类的一句由在途的 #690 改，本分支不碰。现行文档里没有找到把 kv-store 写成
    Python 的地方。仍留在 proto 发布输入（`proto/tools/gen_py.py`、`proto/python/`）、IDL 文件头和测试逻辑里的
    Pyodide/pywrangler 说法没改：改它们会选中多个发布，或属于测试逻辑的取舍，已在本次汇报的“超出范围的建议”里列出。
- 三份私有指针归档改用泛称，细节只留在私有仓库的交接记录：`2026-12-14-private-declarative-checks.md`、
  `2026-12-14-private-core-shadow.md`，以及原先按私有模块命名的那份，改名为
  `2026-12-14-private-analytics-go-port.md`（仓库里没有链接指向旧名）。Branch、Status 与日期不变。
- Storage 的 8 个测试文件（`storage/worker/test/` 与其 `runtime/`）不再用私有应用的名字当测试命名空间，改用合成的
  `sample`（检查大小写的非法用例用 `Sample`）。Storage 的源码与配置里没有这个名字，只改测试。

## 实测证据

- Storage：本地 vitest 跑单测 21 个文件（234 项）与全部运行时测试（14 个文件，50 项）通过；未改动的
  `retention-contract.test.ts` 要 Bazel 导出的 Lean 用例，本地没跑。worker 与 runtime 两个 tsconfig 的
  `tsc --noEmit`、改动文件的 ESLint（`--max-warnings 0`）与 Prettier 通过。
- `.github/scripts/test_wrangler_configs.py`（56 项）与 `tools/service-catalog/tests/test_catalog.py`（58 项）通过；
  改动的 Python 文件过了锁定版本的 `ruff format --check` 与 `ruff check`。
- `platform/tests/bootstrap/test_boundaries.py`（9 项）通过，隧道清单仍能解析，Prettier 通过。
- `tools/handoff/handoff_check.py --repo .`、`test_handoff_check.py` 与 `test_handoff_reap.py` 通过；私有仓库对公开
  交接文件的隐私扫描为 0 个发现。
- 第二轮（Python 说法补漏）：Todofy 网关的 vitest 单测（7 个文件，126 项）与运行时测试（1 项）、网关两个 tsconfig 的
  `tsc --noEmit`、改动文件的 ESLint 与 Prettier 通过；`proto/test/cross-language.test.ts`（3 项，Python 侧用本机
  Python 3.14 与物化的生成代码）通过；`todofy/tests/unit/test_mail_received_schema_legacy.py`（24 项）通过；
  `todofy/tests/runtime/test_second_copy.py` 只改 docstring，要 workerd 与 Bazel 构建的产物，本地只做了语法解析与
  ruff，运行由 CI 覆盖。`doc_links.py` 对现行 Markdown 为 0 个问题。
- 本地没有跑 Bazel；其余检查由分支 `CI gate` 覆盖。

## 上线后检查

- 隧道清单是 `//platform:release`（`release:image:platform`）的输入：只改注释也会选中 Platform 镜像发布，并按规则带上
  Newsletter，所以合入后 `main` 会跑这两个镜像的发布、`Data-plane tunnel secret sync` 与 `VPS deploy`。核对这次运行的
  `VPS deploy` 与同 SHA 的 `Personal cloud reconcile` 都为绿；隧道 Deployment 的 spec 没变，它的 Pod 不应因此滚动。

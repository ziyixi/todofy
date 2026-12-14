# Todofy Core Pyodide & Legacy Python Removal (PR 2)

Branch: wave2c-remove-pyodide
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: todofy

## 已完成

- 在 PR 1（TypeScript `todofy-core`）生产发布与同 SHA `Personal cloud reconcile` 收敛后，删除遗留 Python Worker 源码 `todofy/worker/todofy/`、`todofy/pylock.toml`、旧版 Python 运行时探针入口与 `todofy/tests/unit/` 中仅测旧 Python Worker 的单元测试（保留冻结的 `golden/`、`legacy/` 夹具及跨语言 schema/ops 合同校验测试）。
- 将关键 Python 合同与 SQL 计划测试完整迁为 TypeScript 单测：`todofy/worker/test/mail-events-contract.test.ts`（Lean `mail-events-v1` 合同）、`todofy/worker/test/schema-sql.test.ts`（基于 Node 26 `node:sqlite` 的全部 `migrations/*.sql` 与 `EXPLAIN QUERY PLAN` 校验）以及 `todofy/worker/test/ops-golden.test.ts`（对照冻结 `golden/ops-v1.json` 逐字节校验）。
- 切换 `todofy/app.toml` 与 `todofy/BUILD.bazel` 的 `operations_test` 到 `todofy/worker/test/op-catalog-declared.test.ts`，切换 `todofy/gateway/test/routing.test.ts` 对齐 `todofy/worker/src/core/api-errors.ts`，并为 Python 宿主工具和 `workerd` 场景测试提供轻量的 `todofy/tests/core_constants.py` 与 `todofy/tests/backup_fixture.py`。
- 从 `MODULE.bazel`、`pyproject.toml`、`todofy/pyproject.toml`、`uv.lock`、`tools/bazel/python/` 与 `contracts/backup-retention-v1/implementations.json` 移除 `@todofy_pyodide`、`@workers_runtime_sdk`、`workers-py`、`worker_runtime_lock_test` 及遗留 Python 执行器条目。
- 同步更新 `todofy/README.md`、`todofy/docs/{dev-notes,ci-cd,gateway-contract}.md`、`docs/{bazel,dependencies,backup-second-copies}.md`、`packages/backup-copy/README.md`、`contracts/{mail-events-v1,ops-v1}/` 与 `proto/README.md` 中的运行时路径说明。

## 实测证据

- `bazel test //todofy/worker:check //todofy/gateway:check //todofy/deploy:check //todofy/tests:host_python_tests //todofy/tests/unit:check //todofy/checks:check` 全部通过（含 `ops-golden_test`、`mail-events-contract_test`、`schema-sql_test`、`op-catalog-declared_test`、`retention-contract_test`）。
- `bazel test //todofy/tools/legacy_migration:legacy_d1_roundtrip_test` 及所有修改的 `//todofy/tests/runtime:*` 真实 `workerd` 场景测试在无 `@todofy_pyodide` 环境下通过；`bazel build //todofy:todofy` 构建通过。
- `bazel test //tools/service-catalog:check //tools/cloud-release:check //tools/cloud-config:check //.github/scripts:docs_test //.github/scripts:generated_config_test`、`prettier --check`、`handoff_check.py` 与 `handoff_privacy.py` 通过。

## 后续工作

- 通过完整分支 `CI gate` 后合并，并核验 `main` 的 `CI and deploy`、`Private lane` 与同 SHA `Personal cloud reconcile` 收敛。

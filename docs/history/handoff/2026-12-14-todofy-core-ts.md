# Todofy Core TypeScript Rewrite (PR 1: Implementation & Cutover)

Branch: wave2c-todofy-core-ts
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: todofy

## 已完成

- 在 `todofy/worker/` 新增 TypeScript 实现（`src/core/`、`src/core/sql/`、`src/runtime/`、`src/index.ts`），完整保持与现网 `todofy-core` Worker 名称、Durable Object 类名 `TodofyCore`、`[[migrations]]` (`v1`/`v2`)、D1/R2/Analytics Engine/Service bindings、全部 DO SQLite 表结构以及外部 RPC/HTTP/Wire JSON 协议的兼容。
- 复用共享 TypeScript 包 `@ziyixi/backup-copy`、`@ziyixi/model-router-client`、`@ziyixi/ops-kit` 与 `@ziyixi/proto`。
- 切换 `todofy/wrangler.toml`、`todofy/wrangler.test.toml`、`todofy/BUILD.bazel`、`tools/cloud-release/artifact.py` 与 `.github/actions/release-todofy/action.yml` 到 TypeScript `todofy-core` 构建与发布产物，同时在 `artifact.py` 保留对旧 Python 归档的向后兼容修复路径。
- 在 `todofy/deploy/BUILD.bazel` 增加 `core_bundle_size_test` 守卫，并把 `contracts/backup-retention-v1/implementations.json` 切换到 TypeScript `todofy/worker/src/core/backup.ts:expiredPrefixes` 与 `todofy/worker/test/retention-contract.test.ts`。
- 将 `todofy/tests/runtime/` 的两个探针 Worker（`clients_probe`、`reports_probe`）移入 `todofy/worker/test/` 纳入 ESLint/TS 校验，并将运行时框架切换到 TypeScript `workerd` 启动路径，移除测试期的 Pyodide 下载和缓存依赖。

## 实测证据

- `bazel test //todofy/worker:check`（类型检查、ESLint、核心单测、运维目录与 Lean 备份保留合同测试）全部通过。
- `bazel test //todofy/tests/runtime:runtime_tests` 全部 31 项真实 `workerd` 运行时场景测试全部通过。
- `bazel test //tools/bazel/python:worker_runtime_lock_test //todofy/deploy:check //tools/cloud-release:check //tools/service-catalog:check` 与分支全量 `CI gate` 通过。

## 后续工作

- 合并后核验 `main` 的 `Todofy deploy`（含 gateway 到 `todofy-core` 线上探针）与同 SHA `Personal cloud reconcile` 收敛。
- 后续 PR 2（`wave2c-remove-pyodide`）删除遗留 Python `todofy/worker/todofy/`、`pylock.toml`、`@todofy_pyodide`、`@workers_runtime_sdk`、`workers-py` 与相关文档引用。

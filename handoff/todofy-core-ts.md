# Todofy Core TypeScript Rewrite (PR 1: Implementation & Cutover)

Branch: wave2c-todofy-core-ts
Status: in-progress
Updated: 2026-12-14
Area: todofy

## 已完成

- 在 `todofy/worker/` 新增 TypeScript 实现（`src/core/`、`src/core/sql/`、`src/runtime/`、`src/index.ts`），完整保持与现网 `todofy-core` Worker 名称、Durable Object 类名 `TodofyCore`、`[[migrations]]` (`v1`/`v2`)、D1/R2/Analytics Engine/Service bindings、全部 DO SQLite 表结构以及外部 RPC/HTTP/Wire JSON 协议的兼容。
- 复用共享 TypeScript 包 `@ziyixi/backup-copy`、`@ziyixi/model-router-client`、`@ziyixi/ops-kit` 与 `@ziyixi/proto`。
- 切换 `todofy/wrangler.toml`、`todofy/wrangler.test.toml`、`todofy/BUILD.bazel`、`tools/cloud-release/artifact.py` 与 `.github/actions/release-todofy/action.yml` 到 TypeScript `todofy-core` 构建与发布产物，同时在 `artifact.py` 保留对旧 Python 归档的向后兼容修复路径。
- 在 `todofy/deploy/BUILD.bazel` 增加 `core_bundle_size_test` 守卫，并把 `contracts/backup-retention-v1/implementations.json` 切换到 TypeScript `todofy/worker/src/core/backup.ts:expiredPrefixes` 与 `todofy/worker/test/retention-contract.test.ts`。
- 将 `todofy/tests/runtime/` 的两个探针 Worker（`clients_probe`、`reports_probe`）和运行时框架切换到 TypeScript `workerd` 启动路径，移除测试期的 Pyodide 下载和缓存依赖。

## 待完成

- 确认 `//todofy:check`、全部 `workerd` 运行时场景测试及 `CI gate` 全绿后归档本 handoff 并合并 PR 1。
- 核验 `main` 的 `Todofy deploy`（含 gateway 到 `todofy-core` 线上探针）与同 SHA `Personal cloud reconcile` 收敛。
- PR 2（`wave2c-remove-pyodide`）删除遗留 Python `todofy/worker/todofy/`、`pylock.toml`、`@todofy_pyodide`、`@workers_runtime_sdk`、`workers-py` 与相关文档引用。

## 合并顺序

1. 本分支 PR 1（TypeScript `todofy-core` 实现与线上切流），等待生产发布与对账收敛。
2. 后续 PR 2（清理遗留 Python Worker 代码、Pyodide 外部仓库依赖与文档更新）。

## 上线后检查

- `CI and deploy` 中 `Todofy deploy` 通过且 `Check that the gateway reaches todofy-core` 探针通过。
- 同 SHA `Personal cloud reconcile` 全部非跳过校验与 `Require resolved infrastructure drift` 通过。

# 文档漂移与公开侧泛称小修

Branch: claude/project-thread-299qaa-doc-drift
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: docs, storage, platform

## 已完成

- `platform/k3s/newsletter/services-tunnel.yaml` 的注释不再说镜像版本与 `platform/versions.json` 对齐。实际是两件事：
  数据面隧道镜像的 tag 与 digest 由 Renovate 单独移动（`.github/renovate.json` 的 "Data-plane cloudflared image" 组），
  主机 connector 的钉版在 `platform/versions.json`，走每周升级（`docs/dependency-upgrades.md`），两者版本可以不同。
  只改注释，Deployment 对象不变。
- 去掉“todofy-core 是 Python Worker”的过时说法：`.github/scripts/test_wrangler_configs.py` 的 docstring、
  `tools/service-catalog/tests/test_catalog.py` 的注释、`proto/test/cross-language.test.ts` 的注释。
  `tools/service-catalog/catalog.py` 里同类的一句由在途的 #690 改，本分支不碰。现行文档里没有找到把 kv-store 写成
  Python 的地方。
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
- 本地没有跑 Bazel；其余检查由分支 `CI gate` 覆盖。

## 上线后检查

- 隧道清单是 `//platform:release`（`release:image:platform`）的输入：只改注释也会选中 Platform 镜像发布，并按规则带上
  Newsletter，所以合入后 `main` 会跑这两个镜像的发布、`Data-plane tunnel secret sync` 与 `VPS deploy`。核对这次运行的
  `VPS deploy` 与同 SHA 的 `Personal cloud reconcile` 都为绿；隧道 Deployment 的 spec 没变，它的 Pod 不应因此滚动。

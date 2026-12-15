# 台账写入命令只降不升

Branch: claude/project-thread-299qaa-ledger-decrease
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: ci, tasks

## 已完成

- 起因：`tools/rules/rules.toml` 写明台账"只许下降、不记录上升"，但多数写入命令把今天的计数整份写回。以 SHARED-CODE
  为例，按登记的修复命令跑 `test_shared_code.py --write-baseline`，会把已超上限、但仍在 20 行余量内的 owner（dashboard、
  tasks、todofy 的源码，tasks、newsletter-console 的测试）调高，还会给没有条目的 owner（ui、packages/ui-shell、
  packages/ui-tokens、tools/web-controls）新增条目，没有检查能拦住。
- 改成只降不升（每个条目取旧值与今天的较小者，降到 0 的条目删除，台账没有的条目不新增），各配单元测试：
  - `.github/scripts/test_shared_code.py`：没有条目的 owner 继续按 0 + 20 行放行，不写进台账；只有台账缺失（enforce
    为 false，与原行为一致）或按另一窗口写成时才整份写入今天的计数。失败提示不再建议用 `--write-baseline` 放过偶然相同。
    这收紧了原来的做法：以前失败提示说超出 20 行余量的偶然相同可以重跑写入命令记下升高、在 PR 里写原因；现在 SHARED-CODE
    超出余量没有例外，偶然相同也只能把那段移进共享代码。`AGENTS.md` 本来就不许用 `--write-baseline` 放过新问题，旧提示
    与它矛盾；台账也不记录上升，规则允许的手改升高只有 VISIBILITY。失败提示、模块说明和 `tools/rules/rules.toml` 的 fix
    都明写了这一点。这条收紧没有单独问过 owner；若 owner 想保留偶然相同的出口，应像 VISIBILITY 那样登记一条手改路径。
  - `.github/scripts/test_visibility.py`：只降上限。私有仓库引用的标签确需升高时，手改 `visibility_baseline.json` 并在
    PR 里写原因。
  - `.github/scripts/test_tsconfig_strictness.py`、`.github/scripts/test_lint_coverage.py`：只删已补上的缺口或目录。
  - `.github/scripts/test_python_lint.py`：新增 `--write-baseline --all`，只在新开 Ruff 规则时冻结全部现有问题（与
    `ESLINT_SUPPRESSIONS=all`、私有仓库自己 CLI 的 `--all` 同义）。
  - `.github/scripts/test_python_types.py`、`.github/scripts/test_workflow_lint.py`：剪枝放在新函数 `pruned()`，由
    `main()` 调用。`test_python_types.write_baseline(counts, path)` 保持照写不变，因为私有仓库的 CLI 复用它，并自己先剪枝
    或用 `--all`。
  - `tasks/parity/check_features.py`：只删已完成的 todo，新 todo 照样报错。新增 `tasks/parity/check_features_test.py`
    与 `//tasks/parity:check_features_unit_test`，并入 `//tasks/parity:check`。
- 核对过、无需改的：LINT-TS 与 SIZE 的 `ESLINT_SUPPRESSIONS=prune`（ESLint 的 `--prune-suppressions` 本来只降）；
  MAC-CONTROLS 与 UI-KIT（有升高就拒绝写，缺台账时整份写入，算开规则）；LEAN-CONTRACT 与 REBUILD-PARITY（只能手改，
  检查拒绝新增）；UI（`ui_check.json` 不是计数台账，也没有写入命令）。
- 未改：CSS 的 `CSS_CHECK=baseline` 仍按今天的计数整份重写。合并可以直接写在 `tools/css/check.mjs` 里，但要测它得给
  `main()` 加守卫、新增一个 js_test，本分支不跑 Bazel，验证不了，留给能跑 Bazel 的分支。`tools/rules/rules.toml`、
  `AGENTS.md`、`docs/bazel.md` 和 `tools/css/BUILD.bazel` 的注释已注明：只在修完、没有新问题时运行它。
- 同步更新：`tools/rules/rules.toml`（台账说明，以及 SHARED-CODE、VISIBILITY、PY-STYLE、CSS 的 fix）、`AGENTS.md`、
  `docs/bazel.md`、`docs/architecture.md`、`tools/css/BUILD.bazel`（只改注释）。
- 本分支没有运行任何写入命令，所有台账的数值都没变。

## 实测证据

- 本机测试环境：uv 0.13.14、Python 3.14.7、Ruff 0.17.7、mypy 2.4.1。
- `.github/scripts` 全套 unittest 共 802 项：6 项跳过（见下），`test_bazel_ci` 里私有 Bazel 截止时间的 4 项失败，其余通过。
  那 4 项在未改动的 main 导出树上同样失败（本机 macOS 环境），与本分支无关。
- 用 Ruff 0.17.7 对全仓库跑了 PY-STYLE 的 format 与计数检查，通过。用 mypy 2.4.1 对全仓库跑了 PY-TYPES 检查，在 git 忽略的
  生成 proto Python 模块不存在时通过（与 CI 一致：CI 只暂存声明过的源文件）。本机 `pnpm install` 生成这些模块后，
  `proto/test/python` 会多出新的 mypy 发现，与本分支无关。
- 跳过或没跑的，都不算通过：`test_workflow_lint.py` 里 actionlint、ShellCheck、zizmor 三项因本机没装这些工具而跳过（本分支
  没改工作流或 shell 文件）；`test_go_lint.py` 的 gofmt 项只在 Bazel 的 audit_test 里跑（本分支没改 Go）；
  `test_rebuild_order.py` 核对 `docs/rebuild.md` 的一项在 Bazel 外没有暂存该文件而跳过；`test_release_probes.py` 的 Watch
  D1 一项按设计跳过（Watch 没有 D1）。`docs_test.py` 是 Bazel 的入口包装，要 Bazel 传入的清单，没跑，改为直接跑了它包装的
  `docs_audit.py`（通过）。`tools/handoff/test_private_name_contract.py` 要 Bazel 生成的模块，没跑。
- `tasks/parity/check_features_test.py` 2 项通过；`tasks/parity/check_features.py` 对真实代码树也通过。
- 在台账的临时副本上试跑了新的 SHARED-CODE 写入：所有条目都只降不升（source 合计 2062→1879，test 4250→4106），
  余量内超限的 owner 没有升高，无条目的 owner 没有新增。
- 没有跑 Bazel：新的 py_test 目标和 audit_test 分片交给 CI 验证。

## 上线后检查

- 不部署任何 Worker 或服务。合并后看 main 的 `CI gate` 是否通过。`tasks/parity/**` 在 Tasks Mac 工作流的路径表里，
  所以 main 会发一个新的 Mac 构建，代码与前一版相同，只有构建号变了。
- 之后有人修完问题再跑任一 `--write-baseline` 时，台账 diff 里只应出现下降或删除。当前可以记下的下降有：
  visibility（todofy、tools/bazel），以及 shared code（mailsort、watch、recall 等）。这些留给做相应清理的分支来记。

"""Fixed runners for explicitly declared Python tests and lint checks."""

load("@rules_python//python:defs.bzl", "py_binary", "py_test")

_PYTEST_MAIN = Label("//tools/bazel/python:pytest_main.py")
_UNITTEST_MAIN = Label("//tools/bazel/python:unittest_main.py")
_RUFF_MAIN = Label("//tools/bazel/python:check_ruff.py")
_RUFF = Label("@python_deps//ruff:data")

# Every app's Ruff configuration extends the shared one; check findings above the repository's frozen counts fail.
_RUFF_BASE = Label("//tools/config:ruff_base")
_RUFF_BASELINE = Label("//.github/scripts:python_lint_baseline.json")

def pytest_test(name, srcs, config, plugins = [], args = None, data = [], env = {}, deps = [], **kwargs):
    """Run explicit pytest selectors with the repository's locked runner; by default the first source file."""
    if args == None:
        args = ["$(rootpath %s)" % srcs[0]]
    plugin_args = []
    for plugin in plugins:
        plugin_args.extend(["-p", plugin])
    py_test(
        name = name,
        srcs = srcs + [_PYTEST_MAIN],
        args = ["-c", "$(rootpath %s)" % config, "-p", "no:cacheprovider"] + plugin_args + args,
        data = [config] + data,
        env = env,
        deps = deps + ["@python_deps//pytest"],
        legacy_create_init = False,
        main = _PYTEST_MAIN,
        **kwargs
    )

def unittest_test(name, srcs, modules, args = [], **kwargs):
    """Run the one explicitly declared module through unittest discovery."""
    if len(modules) != 1:
        fail("unittest_test requires exactly one module")
    py_test(
        name = name,
        srcs = srcs + [_UNITTEST_MAIN],
        args = modules + args,
        legacy_create_init = False,
        main = _UNITTEST_MAIN,
        **kwargs
    )

def ruff_test(name, command, config, paths, data = [], baseline = None, **kwargs):
    """Check declared paths using Ruff without a cache.

    `check` passes while no file's count of a rule rises above the frozen findings of code that predates a rule:
    `baseline`, by default .github/scripts/python_lint_baseline.json (another repository, such as the private checkout,
    passes its own, keyed by paths from its root); `format` fails on a file Ruff would change, unless that file's
    `format` count is frozen there too (the main repository's ledger freezes none).
    """
    baseline = baseline or _RUFF_BASELINE
    py_test(
        name = name,
        srcs = [_RUFF_MAIN],
        args = [_rootpath(_RUFF), _rootpath(config), command] + (["--check"] if command == "format" else []) + paths,
        data = [config, _RUFF, _RUFF_BASE, baseline] + data,
        env = {"RUFF_BASELINE": _rootpath(baseline)},
        legacy_create_init = False,
        main = _RUFF_MAIN,
        **kwargs
    )

def ruff_binary(name, command, config, paths, data = [], **kwargs):
    """Run Ruff's local editing command with the same declared toolchain."""
    py_binary(
        name = name,
        srcs = [_RUFF_MAIN],
        args = [_rootpath(_RUFF), _rootpath(config), command] + paths,
        data = [config, _RUFF, _RUFF_BASE] + data,
        legacy_create_init = False,
        main = _RUFF_MAIN,
        **kwargs
    )

def _rootpath(label):
    return "$(rootpath %s)" % label

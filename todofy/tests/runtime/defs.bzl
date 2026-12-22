"""Run Todofy scenarios through their existing workerd staging runner."""

load("@rules_python//python:defs.bzl", "py_test")

_MAIN = "//tools/bazel/python:todofy_runtime_main.py"
_CONFIG = "//todofy:pyproject.toml"

def todofy_runtime_test(name, sources, data, processes = 1, **kwargs):
    """Run scenario files in one Bazel test, which start their servers once; or in several pytest processes.

    Every process starts the shared servers its files use, so several help only files that start their own.
    """
    py_test(
        name = name,
        srcs = sources + [_MAIN],
        args = [
            "-c",
            "$(rootpath %s)" % _CONFIG,
            "-p",
            "no:cacheprovider",
            "-p",
            "xdist.plugin",
            "-p",
            "xdist.looponfail",
        ] + ([
            "-n",
            str(processes),
            "--dist",
            "loadfile",
        ] if processes > 1 else []) + ["$(rootpath %s)" % source for source in sources],
        data = [_CONFIG] + data,
        legacy_create_init = False,
        main = _MAIN,
        **kwargs
    )

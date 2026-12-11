"""Raw clock reads stay where a contract's cases test them: one test per package that reads research clocks.

    clock_reads_test(
        name = "clock_reads_test",
        config = "clock_reads.json",
        srcs = ["//packages/research-datasets/src/research_datasets:python_sources"],
    )

runs check_clock_reads.py on the package's config (beside its BUILD file) with the sources it scans as data. The
private repository loads this file as `@personal_cloud//tools/clock-reads:defs.bzl`.
"""

load("@rules_python//python:defs.bzl", "py_test")

_CHECK = Label("//tools/clock-reads:check_clock_reads.py")

def clock_reads_test(name, config, srcs, **kwargs):
    """Fail when the package reads a raw clock outside its registered functions and baseline."""
    py_test(
        name = name,
        size = "small",
        srcs = [_CHECK],
        main = _CHECK,
        args = ["$(rootpath %s)" % config],
        data = [config] + srcs,
        legacy_create_init = False,
        **kwargs
    )

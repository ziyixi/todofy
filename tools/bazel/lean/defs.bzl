"""Lean contracts: a statement Lean's kernel checks, and the cases it exports for every implementation to run.

A contract is one Lean file (core library only) that states the rules, proves what they guarantee, and has a `main`
that writes the test cases: `lean --run <file> <out.json> <exporter args...>`. Implementations stay hand-written; each
one's own test reads the cases and is listed in `implementations`, so the contract names everything it holds to it.

    lean_contract(
        name = "check",
        src = "ResearchClock.lean",
        cases = "cases",
        exporter_data = ["calendar.txt"],
        exporter_args = ["$(execpath calendar.txt)", "2014-01-01", "2030-12-31"],
        implementations = ["//packages/research-datasets/tests:test_clock_contract"],
    )

makes `<name>_proofs` (compiles with warnings as errors, refuses declared axioms and code that runs other than what
was proved, and audits every theorem's axioms), the genrule `<cases>` writing `<cases>.json` (stamped with the
SHA-256 of the statement), and the test suite `<name>` of the proofs and the implementations. Supported on Linux
(x86-64/arm64) and macOS (arm64/x86-64); targets are skipped on other hosts.
"""

load("@rules_python//python:defs.bzl", "py_test")

_LEAN = Label("@lean_toolchain//:bin/lean")
_LEAN_FILES = Label("@lean_toolchain//:files")
_CHECK = Label("//tools/bazel/lean:check_lean.py")
_EXPORT = Label("//tools/bazel/lean:export_cases")

LEAN_COMPATIBLE_WITH = select({
    Label("@lean_toolchain//:linux_x86_64"): [],
    Label("@lean_toolchain//:linux_aarch64"): [],
    Label("@lean_toolchain//:macos_aarch64"): [],
    Label("@lean_toolchain//:macos_x86_64"): [],
    "//conditions:default": [Label("@platforms//:incompatible")],
})

def lean_contract(
        name,
        src,
        cases = None,
        exporter_args = [],
        exporter_data = [],
        implementations = [],
        axioms = ["propext", "Quot.sound", "Classical.choice"],
        cases_visibility = None,
        **kwargs):
    """Check a Lean contract's proofs, export its cases, and group the tests that hold implementations to it."""
    py_test(
        name = name + "_proofs",
        size = "small",
        srcs = [_CHECK],
        main = _CHECK,
        args = ["$(rootpath %s)" % _LEAN, "$(rootpath %s)" % src] + ["--axiom=" + axiom for axiom in axioms],
        data = [src, _LEAN, _LEAN_FILES],
        legacy_create_init = False,
        target_compatible_with = LEAN_COMPATIBLE_WITH,
        **kwargs
    )
    if cases:
        native.genrule(
            name = cases,
            srcs = [src] + exporter_data,
            outs = [cases + ".json"],
            cmd = " ".join(
                ["$(execpath %s)" % _EXPORT, "$(execpath %s)" % _LEAN, "$(execpath %s)" % src, "$@"] + exporter_args,
            ),
            tools = [_EXPORT, _LEAN, _LEAN_FILES],
            target_compatible_with = LEAN_COMPATIBLE_WITH,
            visibility = cases_visibility,
        )
    native.test_suite(
        name = name,
        tests = [":" + name + "_proofs"] + implementations,
        **kwargs
    )

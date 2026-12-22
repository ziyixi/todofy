"""The sources of an app's web UI in one call (docs/service-kit.md): one library, one test target, from the files that are
there and the packages its package.json names.

    <app>/web/BUILD.bazel      web_package(...)  # tools/bazel/web.bzl
    <app>/web/src/BUILD.bazel  web_sources(protos = ["//proto/links/ui/v1:ts"], vitest = vitest.vitest_test)
"""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@npm//:defs.bzl", "npm_link_targets")
load("//tools/bazel:js.bzl", "copied_source_files", "proto_vitest_test", "workspace_link")
load("//tools/bazel/audit:audit_files.bzl", "source_audit_files", "SOURCE_SUBPACKAGE_AUDIT_EXCLUDES")

_CODE = ["**/*.ts", "**/*.tsx"]
_TESTS = ["**/*.test.ts", "**/*.test.tsx"]

# What tests share.
_TEST_SUPPORT = ["setup.ts", "test/**"]

def web_sources(vitest, protos = [], deps = [], test_deps = [], kits = []):
    """`<app>/web/src/`: every source file as one library, `:lib`, and every test in one target, `:test/unit_test`.

    One target of each kind: any page imports most of the others, so the files rerun together anyway, and a target of its
    own costs a test file more than its cases do.

    Args:
      vitest: the web package's `vitest.vitest_test`.
      protos: the proto libraries the sources and the tests import.
      deps: what else they import from outside `<app>/web` (the Worker's `:web_types`, a contract's fixtures).
      test_deps: what only the tests import from outside this directory (`<app>/web/test`'s setup and helpers).
      kits: workspace packages that import `@ziyixi/proto` (`owner-client`), as in web_package.
    """
    app = native.package_name().split("/")[0]
    web = "//" + app + "/web"
    npm = web + ":node_modules/"
    linked = [npm + "@ziyixi/" + name for name in ["proto"] + kits]
    packages = [target for target in npm_link_targets(package = app + "/web") if target not in linked]
    runtime = [target for target in npm_link_targets(package = app + "/web", dev = False) if target not in linked]
    shipped = native.glob(["**"], exclude = _TESTS + _TEST_SUPPORT + ["BUILD.bazel"])
    code = native.glob(_CODE, allow_empty = True, exclude = _TESTS + _TEST_SUPPORT)
    tests = native.glob(_TESTS, allow_empty = True)

    for kit in kits:
        workspace_link(name = kit + "_link", src = "//packages/" + kit + ":pkg", project = app + "/web")
    js_library(
        name = "lib",
        srcs = shipped,
        data = [":" + kit + "_link" for kit in kits],
        types = code,
        deps = protos + deps + runtime,
    )
    # Its name keeps what Bazel generates for it out of the directories whose sources a test reads (no-external.test.ts).
    proto_vitest_test(
        name = "test/unit_test",
        # Several unit tests share a CI runner.
        args = ["--maxWorkers=2"],
        config = web + ":test_config",
        data = native.glob(_TEST_SUPPORT, allow_empty = True, exclude = _TESTS) + test_deps + packages + [
            # What a package imports from beside itself: the testing library Vitest, ui-charts its own D3.
            "//:node_modules/vitest",
            web + ":application_sources",
            web + ":package_json",
        ] + ([web + ":ui_charts_links"] if npm + "@ziyixi/ui-charts" in runtime else []),
        project = app + "/web",
        runner = vitest,
        tags = ["unit"],
        tests = [":" + test for test in tests],
        deps = [":lib"],
    )

    # What the bundle reads. Tests are left out, so a change to one neither builds nor releases the app again.
    copied_source_files(name = "application_sources_srcs", srcs = shipped)
    copied_source_files(name = "typecheck_project_srcs", srcs = native.glob(_CODE, allow_empty = True))
    copied_source_files(name = "lint_sources", srcs = native.glob(_CODE, allow_empty = True))
    native.exports_files(
        native.glob(["**"], exclude = SOURCE_SUBPACKAGE_AUDIT_EXCLUDES),
        visibility = ["//" + app + ":__subpackages__"],
    )
    source_audit_files(exclude = SOURCE_SUBPACKAGE_AUDIT_EXCLUDES, patterns = ["**"])
    native.test_suite(name = "check", tests = [":test/unit_test"])
    native.test_suite(name = "unit_tests", tests = [":test/unit_test"])

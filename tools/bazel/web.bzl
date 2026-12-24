"""The root package of an app's Vite web UI (<app>/web): its proto link, bundle, type check, lint and suites.

The npm packages come from the UI's package.json and the proto libraries from its sources (web_sources), so the bundle,
the type check, the lint and the tests all have what an import needs.
"""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@aspect_rules_ts//ts:defs.bzl", "ts_config", "ts_project")
load("@npm//:defs.bzl", "npm_link_targets")
load("//proto/bazel:ts_package.bzl", "proto_package")
load("//tools/bazel:js.bzl", "vite_bundle", "workspace_package_link", "workspace_runtime_links")
load("//tools/bazel/audit:audit_files.bzl", "source_audit_files")
load("//tools/bazel/lint:defs.bzl", "eslint_test")

# The web UIs' shared TypeScript flags (tools/config/tsconfig.web.json and tsconfig.web-react.json), which a UI's
# tsconfig.json may extend: as ts_configs for the type check, as plain files for the lint and the bundle. Vite's
# transform reads the UI's tsconfig.json and the base it extends, so both are bundle inputs: left out, the build saw
# them only when another action had already copied them into the output tree.
_WEB_TSCONFIGS = [
    "//tools/config:web_react_tsconfig",
    "//tools/config:web_tsconfig",
]
_WEB_TSCONFIG_FILES = "//tools/config:web_tsconfig_files"

# The development packages the bundle runs with; the others are for the type check, the lint and the tests.
_BUILD_NPM = [
    "@vitejs/plugin-react",
    "vite",
    "vitest",
]

# Workspace packages that import `@ziyixi/proto`: each is copied next to the app, so the proto it imports is the app's.
_PROTO_KITS = ["owner-client", "planning-ui"]

def web_npm(app):
    """What `<app>/web/package.json` names, by package: the labels, the ones it ships with, and the `kits` among them.

    A kit and `@ziyixi/proto` are in no list: the app links its own copy of each.
    """
    web = app + "/web"
    linked = {}
    for dev in [True, False]:
        targets = npm_link_targets(package = web, dev = dev)
        linked[dev] = {target.split(":node_modules/")[1]: target for target in targets}
    own = ["@ziyixi/proto"] + ["@ziyixi/" + kit for kit in _PROTO_KITS]
    every = linked[True] | linked[False]
    return struct(
        all = {name: target for name, target in every.items() if name not in own},
        kits = [kit for kit in _PROTO_KITS if "@ziyixi/" + kit in every],
        runtime = {name: target for name, target in linked[False].items() if name not in own},
    )

def web_package(
        vite,
        deps = [],
        bundle_deps = [],
        out_dir = "dist",
        links_elsewhere = False,
        resolve_json_module = True,
        compiler_options = {},
        checks = []):
    """Declare the shared targets of `<app>/web`.

    A UI that holds or names more than its page and assets says so in `dist-rules.js` (tools/bundle-size/finish-dist.mjs).

    Args:
      vite: the package's `vite.vite_binary` (from its own `@npm//<app>/web:vite/package_json.bzl`).
      deps: other inputs of the type check and the lint (fixtures, the Worker's declarations the UI imports).
      bundle_deps: inputs the bundle needs too (generated navigation); also in the type check and the lint.
      out_dir: the bundle's output directory.
      links_elsewhere: whether its pages link to other sites; without it an absolute address in a script fails the build.
      resolve_json_module: the tsconfig's resolveJsonModule, None when it leaves it unset (the type check must match).
      compiler_options: compiler options of the type check beyond noEmit (e.g. `paths`).
      checks: tests that `:check` runs besides the ones every UI has (e.g. `:open_check`).
    """
    app = native.package_name().split("/")[0]
    web = "//" + app + "/web"
    lib = web + "/src:lib"
    npm = web_npm(app)
    common = [target for name, target in npm.all.items() if name in npm.runtime or name in _BUILD_NPM]
    types = [target for name, target in npm.all.items() if name not in npm.runtime and name not in _BUILD_NPM]
    if "react" in npm.runtime:
        # The shared packages' declarations read React's from the root.
        types += ["//:node_modules/@types/react", "//:node_modules/@types/react-dom", "//:node_modules/vitest"]

    native.exports_files(
        [
            "index.html",
            "package.json",
            "tsconfig.json",
            "vite.config.ts",
        ],
        visibility = ["//" + app + ":__subpackages__"],
    )
    js_library(name = "source_index_html", srcs = ["index.html"])
    js_library(name = "package_json", srcs = ["package.json"])
    js_library(name = "test_config", srcs = ["vite.config.ts"])
    native.alias(name = "lib", actual = lib)
    js_library(
        name = "application_sources",
        srcs = [web + "/src:application_sources_srcs"] + native.glob(
            [
                "public/**",
                "index.html",
                "_headers",
                "_redirects",
            ],
            allow_empty = True,
        ),
    )

    if "@ziyixi/ui-charts" in npm.runtime:
        # The charts' own packages (D3), for the tests that draw one.
        workspace_runtime_links(
            name = "ui_charts_links",
            src = "//packages/ui-charts:pkg",
            exclude = npm.runtime.keys(),
        )

    for kit in npm.kits:
        workspace_package_link(name = kit.replace("-", "_") + "_bundle_link", src = "//packages/" + kit + ":pkg")
    bundle_deps = bundle_deps + [":" + kit.replace("-", "_") + "_bundle_link" for kit in npm.kits]

    # The proto libraries are the ones the sources name (web_sources).
    proto_package(name = "bundle_proto", deps = [lib])
    workspace_package_link(
        name = "bundle_proto_link",
        src = ":bundle_proto",
        runtime_dependencies = ["@bufbuild/protobuf"],
    )

    vite(name = "vite")
    vite_bundle(
        name = "bundle",
        # Its size, and that it asks no other origin for anything.
        dist_check = "//tools/bundle-size:finish-dist.mjs",
        dist_rules = "dist-rules.js" if native.glob(["dist-rules.js"], allow_empty = True) else None,
        links_elsewhere = links_elsewhere,
        out_dir = out_dir,
        tool = ":vite",
        deps = [
            ":application_sources",
            ":bundle_proto_link",
            ":tsconfig.json",
            _WEB_TSCONFIG_FILES,
        ] + common + bundle_deps + ["//tools/bundle-size:finish_dist", lib],
    )

    ts_config(name = "web_config", src = ":tsconfig.json", deps = _WEB_TSCONFIGS)
    ts_project(
        name = "typecheck_project",
        srcs = [
            ":bundle_proto_wire_types",
            ":vite.config.ts",
            web + "/src:typecheck_project_srcs",
        ],
        extends = ":web_config",
        no_emit = True,
        resolve_json_module = resolve_json_module,
        tsconfig = {
            "compilerOptions": dict({"noEmit": True}, **compiler_options),
            "include": [],
            "exclude": [],
        },
        deps = [":bundle_proto_link"] + common + types + deps + bundle_deps,
    )
    native.alias(name = "typecheck", actual = ":typecheck_project_typecheck")

    eslint_test(
        name = "lint",
        data = [
            ":application_sources",
            ":bundle_proto_link",
            ":package.json",
            ":tsconfig.json",
            _WEB_TSCONFIG_FILES,
        ] + common + types + deps + bundle_deps,
        sources = [web + "/src:lint_sources"] + native.glob(
            [
                "test/**/*.ts",
                "test/**/*.mts",
                "*.js",
                "*.ts",
            ],
            allow_empty = True,
        ),
    )
    native.test_suite(name = "typecheck_tests", tests = [":typecheck_project_typecheck_test"])
    native.test_suite(
        name = "check",
        tests = [":lint", ":typecheck_project_typecheck_test", ":ui_check", web + "/src:check"] + checks,
    )
    native.test_suite(name = "unit_tests", tags = ["unit"], tests = [web + "/src:unit_tests"])

    source_audit_files(
        patterns = [
            "*",
            "public/**",
            "src/**",
        ],
        deps = [web + "/src:source_audit_files"],
    )

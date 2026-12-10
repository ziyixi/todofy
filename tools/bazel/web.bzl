"""The root package of an app's Vite web UI (<app>/web): its proto link, bundle, type check, lint and suites.

One call replaces the ~200 lines every web root used to repeat. The npm packages and labels an app passes reach the
bundle, the type check and the lint together, so an import cannot be missing from one of them.
"""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@aspect_rules_ts//ts:defs.bzl", "ts_config", "ts_project")
load("//proto/bazel:ts_package.bzl", "proto_package")
load("//tools/bazel:js.bzl", "vite_bundle", "workspace_package_link")
load("//tools/bazel/audit:audit_files.bzl", "source_audit_files")
load("//tools/bazel/lint:defs.bzl", "eslint_test")

# The web UIs' shared TypeScript flags (tools/config/tsconfig.web.json and tsconfig.web-react.json), which a UI's
# tsconfig.json may extend: as ts_configs for the type check, as plain files for the lint. The bundle reads no tsconfig.
_WEB_TSCONFIGS = [
    "//tools/config:web_react_tsconfig",
    "//tools/config:web_tsconfig",
]
_WEB_TSCONFIG_FILES = "//tools/config:web_tsconfig_files"

# The workspace stylesheets every web UI bundles, besides Vite and Vitest.
_COMMON_NPM = [
    "@ziyixi/ui-shell",
    "@ziyixi/ui-tokens",
    "vite",
    "vitest",
]

def web_package(
        app,
        vite,
        protos,
        eslint = None,
        npm = [],
        types_npm = ["@types/node"],
        deps = [],
        bundle_deps = [],
        kits = [],
        postbuild = None,
        out_dir = "dist",
        scripts = True,
        script_tests = False,
        resolve_json_module = True,
        compiler_options = {}):
    """Declare the shared targets of `<app>/web`.

    Args:
      app: the app's directory, e.g. "mailsort".
      vite: the package's `vite.vite_binary` (from its own `@npm//<app>/web:vite/package_json.bzl`).
      protos: the proto libraries of `:bundle_proto` besides its `src:lib`.
      eslint: the package's `eslint.eslint_binary`; None when the app lints its web sources elsewhere.
      npm: npm packages the UI imports, besides the common ones; in the bundle, the type check and the lint.
      types_npm: npm packages only the type check and the lint read (type declarations, testing libraries).
      deps: other inputs of the type check and the lint (fixtures, the Worker's declarations the UI imports).
      bundle_deps: inputs the bundle needs too (generated navigation); also in the type check and the lint.
      kits: workspace packages under //packages that import `@ziyixi/proto` (`owner-client`): each is copied next to
        the app as `:<kit>_bundle_link`, so the proto it imports is the app's own; in the bundle, the type check and
        the lint.
      postbuild: the `scripts` file the bundle runs on its output (budget and finishing checks).
      out_dir: the bundle's output directory.
      scripts: whether `<app>/web/scripts` exists (its build checks, lint sources and audit files).
      script_tests: whether `<app>/web/scripts` has tests (its `unit_tests` and `check`).
      resolve_json_module: the tsconfig's resolveJsonModule, None when it leaves it unset (the type check must match).
      compiler_options: compiler options of the type check beyond noEmit (e.g. `paths`).
    """
    web = "//" + app + "/web"
    lib = web + "/src:lib"
    common = [":node_modules/" + name for name in _COMMON_NPM + npm]
    types = [":node_modules/" + name for name in types_npm]
    build_checks = [web + "/scripts:build_checks"] if scripts else []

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

    for kit in kits:
        workspace_package_link(name = kit.replace("-", "_") + "_bundle_link", src = "//packages/" + kit + ":pkg")
    bundle_deps = bundle_deps + [":" + kit.replace("-", "_") + "_bundle_link" for kit in kits]

    proto_package(name = "bundle_proto", deps = [lib] + protos)
    workspace_package_link(
        name = "bundle_proto_link",
        src = ":bundle_proto",
        runtime_dependencies = ["@bufbuild/protobuf"],
    )

    vite(name = "vite")
    vite_bundle(
        name = "bundle",
        out_dir = out_dir,
        postbuild = postbuild,
        tool = ":vite",
        deps = [":application_sources", ":bundle_proto_link"] + common + bundle_deps + build_checks + [lib],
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

    checks = [":typecheck_project_typecheck_test"]
    if eslint:
        eslint_test(
            name = "lint",
            data = [
                ":application_sources",
                ":bundle_proto_link",
                ":node_modules/@eslint/js",
                ":node_modules/eslint",
                ":node_modules/jsdom",
                ":node_modules/typescript",
                ":node_modules/typescript-eslint",
                ":package.json",
                ":tsconfig.json",
                _WEB_TSCONFIG_FILES,
            ] + common + types + deps + bundle_deps + build_checks,
            runner = eslint,
            sources = [web + "/src:lint_sources"] + ([web + "/scripts:lint_sources"] if scripts else []) + native.glob(
                [
                    "test/**/*.ts",
                    "test/**/*.mts",
                    "*.js",
                    "*.ts",
                ],
                allow_empty = True,
            ),
        )
        checks = [":lint"] + checks

    script_suites = [web + "/scripts"] if script_tests else []
    native.test_suite(name = "typecheck_tests", tests = [":typecheck_project_typecheck_test"])
    native.test_suite(
        name = "check",
        tests = checks + [suite + ":check" for suite in script_suites] + [web + "/src:check"],
    )
    native.test_suite(
        name = "unit_tests",
        tags = ["unit"],
        tests = [suite + ":unit_tests" for suite in script_suites] + [web + "/src:unit_tests"],
    )

    source_audit_files(
        patterns = [
            "*",
            "public/**",
            "scripts/**",
            "src/**",
        ],
        deps = ([web + "/scripts:source_audit_files"] if scripts else []) + [web + "/src:source_audit_files"],
    )

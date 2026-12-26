"""The root package of an owner-app Worker (<app>/worker): its links, type checks, lint, smoke test and suites.

One call replaces the ~300 lines every Worker used to repeat. The workspace packages an app imports (`kits`) are
linked once and reach every type check, the lint and the smoke test, so a new kit cannot be missing from one of them.
What differs between apps is passed in: the proto libraries, the app's own extra inputs, and its optional smoke test.
"""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@aspect_rules_ts//ts:defs.bzl", "ts_config", "ts_project")
load("@npm//:defs.bzl", "npm_link_targets")
load("//proto/bazel:ts_package.bzl", "proto_package")
load("//tools/bazel:js.bzl", "workspace_package_link")
load("//tools/bazel/audit:audit_files.bzl", "source_audit_files")
load("//tools/bazel/lint:defs.bzl", "eslint_test")

# The proto libraries most owner-app Workers' APIs use (errors, ops, the transcoder and its wire JSON): a starting point
# for `protos`, as `WORKER_PROTOS + [...]`.
WORKER_PROTOS = [
    "//proto/common/errors/v1:ts",
    "//proto/ops/catalog/v1:ts",
    "//proto/ops/v1:ts",
    "//proto/ts:field-mask",
    "//proto/ts:http-transcoder",
    "//proto/ts:page-token",
    "//proto/ts:protobuf",
    "//proto/ts:protobuf-wkt",
    "//proto/ts:read-capped",
    "//proto/ts:rpc-status",
    "//proto/ts:wire-json",
]

# The Workers' shared TypeScript flags (tools/config/tsconfig.worker.json), which an app's tsconfig.json extends: as a
# ts_config for the type checks, and as a plain file for every other action that reads the app's tsconfig.json.
_WORKER_TSCONFIG = "//tools/config:worker_tsconfig"
_WORKER_TSCONFIG_FILE = "//tools/config:worker_tsconfig_file"

_NO_EMIT = {
    "compilerOptions": {"noEmit": True},
    "include": [],
    "exclude": [],
}

def kit_link(kit):
    """The label of a workspace package's link in a Worker's root package: `edge-auth` -> `:edge_auth_types_link`."""
    return ":" + kit.replace("-", "_") + "_types_link"

def _npm_dependencies(kit):
    """The npm packages the kit's own package.json depends on; other workspace packages are kits the app names."""
    scope = "//packages/" + kit + ":node_modules/"
    names = [target.removeprefix(scope) for target in npm_link_targets(package = "packages/" + kit, dev = False)]
    return [name for name in names if not name.startswith("@ziyixi/")]

def worker_package(
        app,
        wrangler,
        protos,
        kits,
        deps = [],
        npm = [],
        types_npm = [],
        types_srcs = [],
        types_data = [],
        runtime_deps = [],
        lint_data = [],
        runtime_srcs = [],
        smoke_test = None,
        smoke_data = [],
        web_types = False,
        checks = [],
        runtime_types = True,
        resolve_json_module = True):
    """Declare the shared targets of `<app>/worker`.

    Args:
      app: the app's directory, e.g. "mailsort".
      wrangler: the package's `wrangler.wrangler_binary`.
      protos: the proto libraries of `:proto_types_package` besides its `src:lib` (often `WORKER_PROTOS + [...]`).
      kits: the workspace packages under //packages the Worker imports (`edge-auth`, `ops-kit`, ...).
      deps: the app's own inputs of every type check and the lint (prompts, shared code, contracts).
      npm: npm packages beyond the common ones, in every type check and the lint (`@cloudflare/puppeteer`).
      types_npm: npm packages only the unit type check and the lint read (`smol-toml`).
      types_srcs: sources of the unit type check beyond the Vitest configurations and the source and test files.
      types_data: data of the unit type check beyond the Vitest configurations.
      runtime_deps: inputs only the runtime and smoke type checks need.
      lint_data: inputs only the lint needs.
      runtime_srcs: sources of the runtime type check beyond the test sources.
      smoke_test: the `tsx.tsx_test` rule when the app has a smoke test (test/smoke/smoke.mts) and its type check.
      smoke_data: the smoke test's inputs beyond the common ones.
      web_types: declare `:web_types`, the declarations of `src:web_types_srcs`, which the web app imports.
      checks: further tests of `:check` that the BUILD file declares itself.
      runtime_types: declare `:runtime_types`, the type check of test/runtime under its own tsconfig. False when the
        unit type check already covers the runtime tests (the Worker's tsconfig includes them).
      resolve_json_module: whether the Worker's tsconfig.json sets resolveJsonModule (the type checks must match it).
    """
    worker = "//" + app + "/worker"
    lib = worker + "/src:lib"

    # An app whose tests all run the real Worker (<app>/faults) has no test directory. One whose tests are plain Node test
    # files (test/*.test.mjs) has the directory without a Vitest configuration: nothing in it takes part in a type check.
    has_tests = bool(native.subpackages(include = ["test"], allow_empty = True))
    has_vitest = bool(native.glob(["vitest.config.ts"], allow_empty = True))
    links = [kit_link(kit) for kit in kits]
    node_modules = [":node_modules/" + name for name in npm]
    types_node_modules = [":node_modules/" + name for name in types_npm]

    # An app tested in workerd from outside this package has no runtime configuration, and no Miniflare of its own.
    runtime_config = native.glob(["vitest.runtime.config.ts"], allow_empty = True)
    runtime_npm = [":node_modules/esbuild", ":node_modules/miniflare"] if runtime_config else []
    runtime_types = runtime_types and bool(runtime_config)
    configs = (["vitest.config.ts"] if has_vitest else []) + runtime_config

    native.exports_files(
        ["package.json", "tsconfig.json"] + configs,
        visibility = ["//" + app.split("/")[0] + ":__subpackages__"],
    )
    native.alias(name = "package_json", actual = ":package_metadata")
    js_library(name = "package_metadata", srcs = [":package.json"])
    if has_vitest:
        js_library(name = "test_config", srcs = ["vitest.config.ts"])
    if runtime_config:
        js_library(name = "runtime_test_config", srcs = runtime_config)
    native.alias(name = "lib", actual = lib)

    proto_package(name = "proto_types_package", deps = [lib] + protos)
    workspace_package_link(
        name = "proto_types_link",
        src = ":proto_types_package",
        runtime_dependencies = ["@bufbuild/protobuf"],
    )
    for kit in kits:
        workspace_package_link(
            name = kit_link(kit)[1:],
            src = "//packages/" + kit + ":pkg",
            runtime_dependencies = _npm_dependencies(kit),
        )

    # All of them, for a bundle or a test the macros do not declare.
    native.filegroup(name = "package_links", srcs = links + [":proto_types_link"])

    ts_project(
        name = "types",
        srcs = types_srcs + configs + [worker + "/src:types_srcs"] + ([worker + "/test:types_srcs"] if has_vitest else []),
        data = types_data + configs,
        no_emit = True,
        resolve_json_module = resolve_json_module,
        tsconfig = ":worker_config",
        deps = links + node_modules + types_node_modules + deps + [
            ":node_modules/@cloudflare/workers-types",
            ":node_modules/@types/node",
            ":proto_types_link",
            lib,
        ] + ([
            ":node_modules/vitest",
            # The synthetic issuer the unit tests sign requests with (jwt.mts), as declarations.
            "//tools/worker-test:types",
        ] if has_vitest else []),
    )
    native.alias(name = "typecheck", actual = ":types_typecheck")
    wrangler(name = "wrangler")
    js_library(
        name = "application_sources",
        srcs = [worker + "/src:application_sources_srcs"] + native.glob([
            "package.json",
            "tsconfig.json",
        ]),
        # The shared flags the tsconfig.json may extend: the bundle and the tests read it with that file.
        deps = [_WORKER_TSCONFIG_FILE],
    )

    ts_config(name = "worker_config", src = ":tsconfig.json", deps = [_WORKER_TSCONFIG])
    runtime_types_deps = links + node_modules + deps + runtime_deps + runtime_npm + [
        ":node_modules/@cloudflare/workers-types",
        ":node_modules/@types/node",
        ":node_modules/vitest",
        ":proto_types_link",
        "//:node_modules/@cloudflare/workers-types",
        lib,
        "//tools/worker-test:types",
        "//tools/workerd-cpu:types",
    ] + ([worker + "/test:test_support"] if has_vitest else [])
    typechecks = [":types_typecheck_test"]
    if runtime_types:
        ts_config(
            name = "runtime_config",
            src = worker + "/test:source_runtime_tsconfig_json",
            deps = [":worker_config"],
        )
        ts_project(
            name = "runtime_types",
            srcs = [":proto_types_package_wire_types"] + runtime_srcs + [worker + "/test:runtime_types_srcs"],
            extends = ":runtime_config",
            no_emit = True,
            resolve_json_module = resolve_json_module,
            tsconfig = _NO_EMIT,
            deps = runtime_types_deps,
        )
        typechecks = [":runtime_types_typecheck_test"] + typechecks

    eslint_test(
        name = "lint",
        data = links + node_modules + types_node_modules + deps + lint_data + runtime_npm + [
            ":application_sources",
            ":node_modules/@cloudflare/workers-types",
            ":node_modules/@types/node",
            ":node_modules/typescript",
            ":node_modules/wrangler",
            ":package.json",
            ":proto_types_link",
            ":tsconfig.json",
            _WORKER_TSCONFIG_FILE,
            "//:node_modules/@cloudflare/workers-types",
            lib,
            "//tools/worker-test:types",
            "//tools/workerd-cpu:types",
        ] + ([worker + "/test:" + name for name in ["lint_data", "runtime_helpers", "test_support"]] + [":node_modules/vitest"] if has_vitest else []),
        sources = [worker + "/src:lint_sources"] + ([worker + "/test:lint_sources"] if has_tests else []) + native.glob(
            [
                "scripts/**/*.mjs",
                "*.mjs",
                "*.js",
                "*.ts",
            ],
            allow_empty = True,
        ),
    )

    smoke = []
    if smoke_test:
        ts_config(
            name = "smoke_config",
            src = worker + "/test:source_smoke_tsconfig_json",
            deps = [":worker_config"],
        )
        ts_project(
            name = "smoke_types",
            srcs = [":proto_types_package_wire_types", worker + "/test:smoke_types_srcs"],
            extends = ":smoke_config",
            no_emit = True,
            resolve_json_module = resolve_json_module,
            tsconfig = _NO_EMIT,
            deps = runtime_types_deps + [worker + "/test:runtime_helpers"],
        )
        smoke_test(
            name = "smoke_test",
            size = "large",
            args = ["test/smoke/smoke.mts"],
            chdir = app + "/worker",
            data = links + smoke_data + [
                ":application_sources",
                ":package.json",
                ":proto_types_link",
                ":wrangler",
                "//" + app + ":test_config",
                "//" + app + "/web:bundle",
                lib,
                worker + "/test:runtime_helpers",
                worker + "/test:smoke_support",
                worker + "/test:test_support",
                "//tools/worker-test:lib",
            ],
            env = {"BAZEL_WRANGLER": "$(rootpath :wrangler)"},
            tags = [
                "smoke",
                "workerd",
            ],
        )
        typechecks.append(":smoke_types_typecheck_test")
        smoke = [":smoke_test"]

    checks = list(checks)
    if web_types:
        ts_project(
            name = "web_types",
            srcs = [worker + "/src:web_types_srcs"],
            declaration = True,
            emit_declaration_only = True,
            extends = ":worker_config",
            resolve_json_module = resolve_json_module,
            tsconfig = {
                "compilerOptions": {"noEmit": False},
                "include": [],
                "exclude": [],
            },
            deps = [
                ":node_modules/@cloudflare/workers-types",
                ":proto_types_link",
            ],
        )
        checks.append(":web_types_typecheck_test")

    native.test_suite(name = "typecheck_tests", tests = typechecks)
    native.test_suite(name = "check", tests = [":lint"] + ([worker + "/test:check"] if has_tests else []) + typechecks + smoke + checks)
    if has_tests:
        native.test_suite(name = "unit_tests", tags = ["unit"], tests = [worker + "/test:unit_tests"])
    if has_vitest:
        native.test_suite(name = "runtime_tests", tests = [worker + "/test:runtime_tests"])

    source_audit_files(
        patterns = [
            "*",
            "src/**",
            "test/**",
        ],
        deps = [worker + "/src:source_audit_files"] +
               ([worker + "/test:source_audit_files"] if has_tests else []) +
               [check.split(":")[0] + ":source_audit_files" for check in checks if check.startswith(worker + "/")],
    )

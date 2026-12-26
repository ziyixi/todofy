"""The build files of a Worker app, one call each (docs/service-kit.md): every target its checks, its bundle and its
release need, from the files that are there and the workspace packages its package.json names.

    <app>/BUILD.bazel              worker_app(checks = ["//links/web:check"], web = "//links/web:bundle")
    <app>/worker/BUILD.bazel       worker_code(wrangler = wrangler.wrangler_binary)
    <app>/worker/src/BUILD.bazel   worker_sources(protos = ["//proto/links/ui/v1:ts"], plugins = ["//tools/x:x"])
    <app>/worker/test/BUILD.bazel  worker_tests(vitest = vitest.vitest_test)
    <app>/deploy/BUILD.bazel       worker_deploy()
    <app>/faults/BUILD.bazel       worker_faults(protos = ["//proto/links/ui/v1:ts"], d1 = "DB")

An app whose work takes two Workers released together keeps the second in a directory of its own, with the same files
below it (todofy/gateway/): `worker_part` is its BUILD.bazel, and the app names it in `worker_app(parts = [...])`.

What an app adds is an argument; what every app needs is not one, so a new app cannot leave it out: the release target
CI/CD publishes, the bundle guard, the configuration tests, the lint, the type checks and the audit files.
"""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@bazel_skylib//rules:build_test.bzl", "build_test")
load("@npm//:defs.bzl", "npm_link_targets")
load("@npm//:tsx/package_json.bzl", tsx = "bin")
load("//tools/bazel:cloudflare.bzl", "worker_artifact")
load("//tools/bazel:js.bzl", "copied_source_files", "proto_vitest_test", "ts_source_library", "workerd_vitest_test")
load("//tools/bazel:worker.bzl", "WORKER_PROTOS", "kit_link", "worker_package")
load("//tools/bazel/audit:audit_files.bzl", "source_audit_files", "SOURCE_SUBPACKAGE_AUDIT_EXCLUDES")
load("//tools/bazel/lint:defs.bzl", "scripts_lint")
load("//tools/bundle-size:defs.bzl", "bundle_size_test")
load("//tools/service-kit:defs.bzl", "service_test", "worker_service")
load("//tools/service-kit:plugin.bzl", "plugin_part", "service_check", "use_plugins")

# Workspace packages without a source library: stylesheets, which reach a Worker only through its bundle.
_STYLES = ["ui-kit", "ui-tokens"]

def _app():
    """The Worker's directory: the app's, or that of the app's second Worker (`todofy/gateway`)."""
    parts = native.package_name().split("/")
    for index, part in enumerate(parts):
        if part in ["deploy", "faults", "worker"]:
            return "/".join(parts[:index])
    return native.package_name()

def _own(app):
    """The app's own packages, whichever of its Workers `app` is."""
    return ["//" + app.split("/")[0] + ":__subpackages__"]

def _worker(app):
    return "//" + app + "/worker"

def _kits(app):
    """The workspace packages `<app>/worker/package.json` depends on; the protos come from the libraries themselves."""
    scope = _worker(app) + ":node_modules/@ziyixi/"
    names = [target.removeprefix(scope) for target in npm_link_targets(package = app + "/worker", dev = False) if target.startswith(scope)]
    return sorted([name for name in names if name != "proto"])

def _links(app):
    return [_worker(app) + kit_link(kit) for kit in _kits(app)]

def _inputs(data, tests):
    return sorted({label: None for test in tests for label in data.get(test, [])})

def _export_sources(app, deps = []):
    native.exports_files(
        native.glob(["**"], exclude = SOURCE_SUBPACKAGE_AUDIT_EXCLUDES),
        visibility = _own(app),
    )
    source_audit_files(deps = deps, exclude = SOURCE_SUBPACKAGE_AUDIT_EXCLUDES, patterns = ["**"])

def _worker_root(name, visibility, manifest = [], web = None, tools = [], parts = [], files_only = False):
    """A Worker's configuration, its bundle and what of them a release takes, in the Worker's own directory."""
    app = _app()
    own = _own(app)
    migrations = native.glob(["migrations/*.sql"], allow_empty = True)

    native.exports_files(manifest + ["wrangler.toml"], visibility = own)
    # What reads the app's configuration also gets its second Worker's; the release takes each Worker's own.
    js_library(
        name = "config",
        srcs = manifest + ["wrangler.toml"] + migrations,
        data = [part + ":config" for part in parts],
        visibility = visibility + (["//tools:__pkg__"] if files_only else []),
    )
    native.filegroup(name = "migrations", srcs = migrations, visibility = own)
    if native.glob(["wrangler.test.toml"], allow_empty = True):
        js_library(name = "test_config", srcs = ["wrangler.test.toml"], visibility = own)
    worker_artifact(
        name = name,
        srcs = _links(app) + [
            ":config",
            _worker(app) + ":application_sources",
            _worker(app) + ":proto_types_link",
            _worker(app) + "/src:lib",
        ] + ([web] if web else []),
        bundle_visibility = own,
        directory = app.partition("/")[2],
        files_only = files_only,
        parts = [part + ":release_files" for part in parts],
        tool = _worker(app) + ":wrangler",
        tools = tools,
        visibility = visibility,
        web = web,
    )

def _checks(app):
    return ["//" + app + "/deploy:check", _worker(app) + ":check", _worker(app) + "/src:plugin_check"]

def _audited(app, checks):
    """The audit files of the packages whose checks an app or a second Worker lists."""
    return [
        part.split(":")[0] + ":source_audit_files"
        for part in ["//" + app + "/deploy:check", _worker(app) + ":check"] + checks
    ]

def worker_app(checks = [], web = None, operations_test = None, canary = False, release = [], tools = [], parts = []):
    """`<app>/`: the bundle, the release archive and target, the app's checks and its configuration.

    Args:
      checks: the checks of the app's other parts (its web UI, its tools).
      web: the web UI's bundle.
      operations_test: the test app.toml names as `operations_test`, read by the catalog's own check.
      canary: whether this Worker is the one released when only the shared release recipe changes (docs/ci-cd.md).
      release: what else the release job runs from this app's directory.
      tools: programs built for the release job, which travel in the release archive (`tools/ops-policy.mjs`).
      parts: the app's second Worker (`//todofy/gateway`, a worker_part), checked, declared and released with this one.
    """
    app = _app()
    public = ["//visibility:public"]
    workers = [app] + [part.removeprefix("//") for part in parts]

    _worker_root(
        name = app,
        manifest = ["app.toml"],
        parts = parts,
        tools = tools,
        visibility = public,
        web = web,
    )
    service_check(
        name = "declaration",
        app = "app.toml",
        bundles = ["//" + worker + ":worker_bundle" for worker in workers],
        configs = ["//" + worker + ":wrangler.toml" for worker in workers],
        needs = [_worker(worker) + "/src:plugin_needs" for worker in workers],
        packages = [_worker(worker) + ":package.json" for worker in workers],
    )
    build_test(name = "declaration_test", targets = [":declaration"])
    native.filegroup(
        name = "release",
        srcs = [
            ":" + app,
            ":declaration",
        ] + ["//" + worker + "/deploy:source_deploy_vars_mjs" for worker in workers] + release,
        tags = ["artifact://" + app + ":" + app, "recipe-user:worker", "release:worker:" + app] + (["recipe-canary:worker"] if canary else []),
        visibility = public,
    )
    if operations_test:
        native.filegroup(name = "operations_test", srcs = [operations_test], visibility = ["//tools/service-catalog:__subpackages__"])
    native.test_suite(
        name = "check",
        tests = [":declaration_test"] + _checks(app) + [part + ":check" for part in parts] + checks,
        visibility = public,
    )
    source_audit_files(
        patterns = ["*", "docs/**", "migrations/**"],
        deps = _audited(app, checks) + [part + ":source_audit_files" for part in parts],
    )

def worker_part(checks = [], web = None):
    """`<app>/<part>/`: the app's second Worker, which the app's `worker_app(parts = ...)` releases with its first. It has a
    wrangler.toml, worker/, deploy/ and faults/ of its own; app.toml and the release target stay the app's.

    Args:
      checks: the checks of what else is here (its fault tests).
      web: the web UI's bundle, when this Worker serves it.
    """
    app = _app()
    own = _own(app)
    # The new-app test stages every Worker's configuration by name (tools/new-app/BUILD.bazel).
    _worker_root(name = "release_files", files_only = True, visibility = own + ["//tools/new-app:__pkg__"], web = web)
    native.test_suite(name = "check", tests = _checks(app) + checks, visibility = own)
    source_audit_files(patterns = ["*"], deps = _audited(app, checks))

def worker_code(wrangler, **kwargs):
    """`<app>/worker/`: worker_package (tools/bazel/worker.bzl) with the workspace packages package.json names."""
    app = _app()
    worker_package(
        app = app,
        deps = kwargs.pop("deps", []) + [_worker(app) + "/src:plugin_code"],
        kits = _kits(app),
        protos = kwargs.pop("protos", []),
        wrangler = wrangler,
        **kwargs
    )

def worker_sources(protos = [], plugins = [], deps = [], web_types = []):
    """`<app>/worker/src/`: every source file as one library.

    Args:
      plugins: the plugins the app uses (docs/service-plugins.md): their code, their tests, what they need of the app and
        their fakes come with this one line.
      protos: the proto libraries the sources and tests import, besides the common ones (WORKER_PROTOS).
      deps: other inputs of the sources (contracts, prompts).
      web_types: the files here that the web UI imports (`limits.ts`), as `:web_types`; worker_code says it too.
    """
    app = _app()
    sources = native.glob(["**/*.ts"]) + native.glob(["**/*.json"], allow_empty = True)
    copied_source_files(name = "types_srcs", srcs = sources)
    copied_source_files(name = "lint_sources", srcs = native.glob(["**/*.ts"]))
    copied_source_files(name = "application_sources_srcs", srcs = native.glob(["**"], exclude = ["BUILD.bazel"]))
    ts_source_library(
        name = "lib",
        srcs = sources,
        deps = deps + plugin_part(plugins, "") + protos + WORKER_PROTOS + ["//packages/" + kit + ":lib" for kit in _kits(app) if kit not in _STYLES],
    )
    js_library(name = "entry_metadata", srcs = ["index.ts"] + native.glob(["env.ts"], allow_empty = True))
    if web_types:
        copied_source_files(name = "web_types_srcs", srcs = web_types)
        js_library(name = "web_types", srcs = web_types, deps = [_worker(app) + ":web_types"])
    use_plugins(plugins)

    # A second Worker can use a plugin at the root of the same app.
    prefix = "//" + app.split("/")[0] + "/"
    own = {plugin.split(":")[0]: None for plugin in plugins if plugin.startswith(prefix)}
    _export_sources(app, deps = [package + ":source_audit_files" for package in own])

# Its cases are built by Lean, so it runs on Linux x86-64 only.
_CONTRACT_TEST = "retention-contract.test.ts"

# A file that measures CPU time needs the machine to itself: `cpu.test.ts`, `api-cpu.test.ts`.
_CPU_TEST = "cpu.test.ts"

def _groups(directory, files, alone):
    """The test files of each target by its name: one for all of them, and one for each file that stays alone."""
    prefix = "runtime_" if directory else ""
    groups = {(prefix or "unit_") + "test": [file for file in files if file not in alone]}
    groups.update({
        prefix + file.removeprefix(directory).removesuffix(".test.ts") + "_test": [file]
        for file in files
        if file in alone
    })
    return groups

def worker_tests(vitest, data = {}, npm = [], alone = []):
    """`<app>/worker/test/`: the unit tests (`*.test.ts`), the tests in workerd (`runtime/*.test.ts`), the inputs of the
    smoke run (`smoke/smoke.mts`, a target of worker_code's `smoke_test`) and what the tests share: `fixtures/` and any
    other file here or in a directory of its own.

    The files share one target of each kind: every file reads the whole Worker, so they always rerun together, and
    starting a target of its own costs a file more than its cases do.

    Args:
      vitest: the Worker package's `vitest.vitest_test`.
      data: a file's further inputs, by its path here; those of a file that tests share reach every test.
      npm: npm packages the unit tests import (`smol-toml`).
      alone: test files that stay a target of their own (`budget.test.ts` is `budget_test`): those whose cases Lean builds,
        and one that a narrower check names. `retention-contract.test.ts` always does.
    """
    app = _app()
    worker = _worker(app)
    config = "//" + app + ":config"
    shared = _links(app) + [config]

    unit = native.glob(["*.test.ts"], allow_empty = True)
    runtime = native.glob(["runtime/*.test.ts"], allow_empty = True)
    helpers = native.glob(["**/*.ts"], allow_empty = True, exclude = ["**/*.test.ts", "runtime/**"])
    fixtures = native.glob(["fixtures/**"], allow_empty = True, exclude = ["**/*.ts"])
    harness = native.glob(["runtime/*.ts"], allow_empty = True, exclude = ["runtime/*.test.ts"])
    for file in data:
        if file not in unit + runtime + helpers + harness:
            fail("worker_tests: `data` names %s, which is not here" % file)
    js_library(name = "test_support", srcs = helpers + fixtures, data = _inputs(data, helpers), types = helpers)
    unit_tests = []
    for name, tests in _groups("", unit, alone + [_CONTRACT_TEST]).items():
        if tests:
            proto_vitest_test(
                name = name,
                # Several unit tests share a CI runner.
                args = ["--maxWorkers=2"],
                config = worker + ":test_config",
                data = shared + [":test_support", worker + ":package_json", worker + ":node_modules/vitest"] +
                       [worker + ":node_modules/" + package for package in npm] + _inputs(data, tests),
                project = app + "/worker",
                runner = vitest,
                tags = ["unit"],
                tests = [":" + test for test in tests],
                deps = [worker + "/src:lib"],
            )
            unit_tests.append(":" + name)

    runtime_tests = []
    cpu = [file for file in runtime if file.endswith(_CPU_TEST)]
    for name, tests in _groups("runtime/", runtime, alone + cpu).items():
        if tests:
            tags = ["cpu", "exclusive", "external", "workerd"] if tests[0] in cpu else ["workerd"]
            extra = _inputs(data, tests)
            workerd_vitest_test(
                name = name,
                data = shared + [":test_support", "//tools/worker-test:lib"] + extra + (["//tools/workerd-cpu:lib"] if "cpu" in tags else []),
                env = {"BAZEL_WRANGLER": "$(rootpath " + worker + ":wrangler)"} if worker + ":wrangler" in extra else {},
                project = app + "/worker",
                runner = vitest,
                tags = tags,
                tests = [":" + test for test in tests],
            )
            runtime_tests.append(":" + name)

    tsconfig = native.glob(["runtime/tsconfig.json"], allow_empty = True)
    js_library(
        name = "runtime_helpers",
        srcs = harness + tsconfig,
        data = _links(app) + _inputs(data, harness),
        types = harness,
        deps = ["//tools/worker-test:lib"],
    )
    js_library(name = "runtime_metadata", srcs = harness, deps = ["//tools/worker-test:lib"])
    js_library(name = "source_runtime_tsconfig_json", srcs = tsconfig)
    copied_source_files(name = "types_srcs", srcs = native.glob(["**/*.ts", "**/*.json"], allow_empty = True, exclude = ["runtime/**", "smoke/**"]))
    copied_source_files(name = "runtime_types_srcs", srcs = native.glob(["runtime/**/*.ts"], allow_empty = True))
    copied_source_files(name = "lint_sources", srcs = native.glob(["**/*.ts"]) + native.glob(["**/*.mts", "stubs/*.js"], allow_empty = True))
    copied_source_files(name = "lint_data", srcs = native.glob(["*/tsconfig.json"], allow_empty = True))
    smoke = native.glob(["smoke/**"], allow_empty = True)
    if smoke:
        js_library(name = "source_smoke_tsconfig_json", srcs = ["smoke/tsconfig.json"])
        js_library(name = "smoke_support", srcs = smoke)
        copied_source_files(name = "smoke_types_srcs", srcs = native.glob(["smoke/**/*.mts"]))
    native.test_suite(name = "unit_tests", tests = unit_tests)

    # An empty test_suite would mean every test of the package.
    native.test_suite(name = "runtime_tests", tags = [] if runtime_tests else ["none"], tests = runtime_tests)
    native.test_suite(name = "check", tests = unit_tests + runtime_tests)
    _export_sources(app)

def worker_deploy(data = {}, deps = [], checks = [], worker_name = None):
    """`<app>/deploy/`: the wrapper a release runs (deploy-vars.mjs), the app's own check of its public address afterwards
    (check.sh or check.mjs, if there is one), the tests of the configuration and the bundle guard.

    Args:
      data: a test file's further inputs, by its path here.
      deps: what the wrapper imports beside the shared recipe.
      checks: the tests of what else is here (a program that is not JavaScript).
      worker_name: the Worker's name, when it is not the directory's.
    """
    app = _app()
    worker = _worker(app)
    own = _own(app)

    # The shared recipe code (//tools/cloud-config:worker-deploy) is not a dependency: it belongs to
    # //tools/cloud-release:worker_recipe, which the release names by its recipe-user:worker tag. Tests that load the
    # wrapper list it as data.
    js_library(
        name = "source_deploy_vars_mjs",
        srcs = ["deploy-vars.mjs"],
        visibility = own + ["//tools/cloud-config:__pkg__", "//tools/cloud-config/tests:__pkg__"],
        data = native.glob(["check.sh", "check.mjs"], allow_empty = True),
        deps = deps + ["//tools/cloud-config/secrets:" + (worker_name or app)],
    )
    bundle_size_test(name = "bundle_size_test", bundle = "//" + app + ":worker_bundle", app = app)
    tests = [":bundle_size_test", ":lint"] + checks
    for test in native.glob(["test/*.test.mjs"], allow_empty = True):
        name = test.removeprefix("test/").removesuffix(".test.mjs") + "_test"
        tsx.tsx_test(
            name = name,
            args = ["--test", test],
            chdir = app + "/deploy",
            data = [
                test,
                ":source_deploy_vars_mjs",
                "//" + app + ":config",
                worker + ":node_modules/wrangler",
                worker + ":package_metadata",
                worker + "/src:entry_metadata",
                worker + "/test:runtime_metadata",
                "//:cloud_profile_inputs",
                "//tools/cloud-config:worker-deploy",
                "//tools/cloud-config/tests:app_cases",
            ] + data.get(test, []),
        )
        tests.append(":" + name)
    native.test_suite(name = "check", tests = tests)
    source_audit_files(patterns = ["*", "test/**"])
    scripts_lint()

def worker_faults(protos = [], d1 = None, vars = {}, web = None, fakes = [], data = [], vps = False, worker_name = None, beside = []):
    """`<app>/faults/`: the running Worker with its dependencies mocked, tested by `*.fault.test.ts`.

    Args:
      protos: the proto libraries the tests speak.
      d1: the binding of the D1 database `<app>/migrations` belongs to.
      vars: synthetic secrets and variables beyond the common ones.
      web: the web UI's bundle.
      fakes: the app's own fakes of what no plugin knows (a third party's API).
      data: further files the tests read (a contract's fixtures).
      vps: run every test a second time with workerd serving the Worker by itself, as it would on the VPS.
      worker_name: the Worker's name, when it is not the directory's.
      beside: the `:service` of the app's other Worker, which this one binds: the tests run both as they are released.
    """
    app = _app()
    runs = {"service": False} | ({"service_vps": True} if vps else {})
    for name, self_hosted in runs.items():
        worker_service(
            name = name,
            app = "//" + app.split("/")[0] + ":app.toml",
            beside = beside,
            bundle = "//" + app + ":worker_bundle",
            config = "//" + app + ":wrangler.toml",
            migrations = {"//" + app + ":migrations": d1} if d1 else {},
            protos = protos,
            self_hosted = self_hosted,
            vars = {"ACCESS_OWNER": "owner@example.com", "BUILD_SHA": "test", "DEV_AUTH_BYPASS": "true"} | vars,
            # The rebuild drill runs the apps' services together.
            visibility = _own(app) + ["//tools/rebuild-drill:__pkg__"],
            web = web,
            worker = worker_name or app,
        )
    helpers = native.glob(["*.ts"], allow_empty = True, exclude = ["*.fault.test.ts"])
    ts_source_library(name = "support", testonly = True, srcs = helpers)
    service_test(
        name = "fault_test",
        srcs = native.glob(["*.fault.test.ts"]),
        also = {"vps": ":service_vps"} if vps else {},
        data = data,
        fakes = [":support", _worker(app) + "/src:plugin_fakes"] + fakes,
        lint_srcs = helpers,
        service = ":service",
    )
    source_audit_files()

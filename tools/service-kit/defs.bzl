"""One service, two homes: `vps_service` and `worker_service` describe a service from its app.toml, and `service_test`
turns one test file plus that service into a test of the really running program with its dependencies mocked.

    vps_service(
        name = "service",
        binary = "//platform/go/cmd/platform",
        ...
    )

    service_test(
        name = "fault_test",
        service = ":service",
        srcs = ["observation.fault.test.ts"],
    )

docs/service-kit.md says what the pieces are and how to write a test.
"""

load("@aspect_rules_js//js:defs.bzl", "js_test")
load("@aspect_rules_js//js:providers.bzl", "JsInfo")
load("@npm//tools/bazel/js-deps:vitest/package_json.bzl", vitest = "bin")
load("//tools/bazel:js.bzl", "ts_source_library")
load("//tools/bazel/audit:audit_files.bzl", "source_audit_files")
load("//tools/bazel/lint:defs.bzl", "eslint_test")

ServiceInfo = provider(
    doc = "A service as the tests and the generators see it.",
    fields = {"launch": "The compiled declaration: app.toml's service sections and how the service is started."},
)

_COMMON_ATTRS = {
    "app": attr.label(allow_single_file = [".toml"], mandatory = True, doc = "The app's app.toml."),
    "protos": attr.label_list(providers = [JsInfo], doc = "The TypeScript of the proto packages the service and its dependencies speak."),
    "_declaration": attr.label(default = Label("//tools/service-catalog:service_sections"), executable = True, cfg = "exec"),
}

def _service(ctx, launch, files, program = None, beside = []):
    out = ctx.actions.declare_file(ctx.label.name + ".json")
    ctx.actions.run(
        executable = ctx.executable._declaration,
        inputs = [ctx.file.app],
        outputs = [out],
        arguments = [ctx.file.app.path, "--launch", json.encode(launch), "--out", out.path],
        mnemonic = "ServiceDeclaration",
        progress_message = "Compiling the service declaration of %{label}",
    )
    # Generated proto TypeScript travels as types: the tests run it as it is.
    protos = [dep[JsInfo] for dep in ctx.attr.protos]
    runfiles = ctx.runfiles(files = [out] + files, transitive_files = depset(transitive = [
        part
        for info in protos
        for part in [info.transitive_sources, info.transitive_types, info.npm_sources]
    ])).merge_all([service[DefaultInfo].default_runfiles for service in beside])
    if program:
        runfiles = runfiles.merge(program[DefaultInfo].default_runfiles)
    return [DefaultInfo(files = depset([out]), runfiles = runfiles), ServiceInfo(launch = out)]

def _vps_service_impl(ctx):
    launch = {
        "kind": "process",
        "process": {
            "args": ctx.attr.args_,
            "binary": ctx.executable.binary.short_path,
            "env": ctx.attr.env,
            "health": ctx.attr.health,
            # As a list, because json.encode sorts a dict and the first is the main one.
            "ports": ctx.attr.ports.items(),
        } | ({"data_dir": ctx.attr.data_dir} if ctx.attr.data_dir else {}),
    }
    return _service(ctx, launch, [ctx.executable.binary], ctx.attr.binary)

_vps_service = rule(
    implementation = _vps_service_impl,
    attrs = _COMMON_ATTRS | {
        "args_": attr.string_list(doc = "The arguments that make the program serve."),
        "binary": attr.label(executable = True, cfg = "target", mandatory = True),
        "data_dir": attr.string(doc = "The variable that names the data directory; empty for a service without state."),
        "env": attr.string_dict(doc = "Synthetic values every test starts with."),
        "health": attr.string(default = "/healthz"),
        "ports": attr.string_dict(mandatory = True, doc = "Listener name to the variable with its port, the main one first."),
    },
)

def vps_service(name, binary, app = "app.toml", args = [], **kwargs):
    """A service that runs as a program on the VPS.

    Args:
      name: the target's name.
      binary: the production program.
      app: the app's app.toml.
      args: the arguments that make it serve.
      **kwargs: `ports`, `data_dir`, `env`, `health`, `protos` and the common attributes.
    """
    _vps_service(name = name, app = app, args_ = args, binary = binary, testonly = True, **kwargs)

def _worker_service_impl(ctx):
    options = ctx.actions.declare_file(ctx.label.name + ".options.json")
    ctx.actions.run(
        executable = ctx.executable._options,
        inputs = [ctx.file.config],
        outputs = [options],
        arguments = [ctx.file.config.path, options.path],
        env = {"BAZEL_BINDIR": ".", "HOME": "/tmp", "WRANGLER_SEND_METRICS": "false"},
        mnemonic = "WorkerOptions",
        progress_message = "Reading %{label}'s wrangler.toml",
    )
    bundle = [file for file in ctx.files.bundle if file.is_directory]
    if len(bundle) != 1:
        fail("bundle must be the app's :worker_bundle")
    migrations = {}
    for target, binding in ctx.attr.migrations.items():
        migrations[binding] = target.files.to_list()[0].dirname.removeprefix(ctx.bin_dir.path + "/")
    launch = {
        "kind": "worker",
        "worker": {
            "bundle": bundle[0].short_path,
            "migrations": migrations,
            "name": ctx.attr.worker,
            "options": options.short_path,
            "self_hosted": ctx.attr.self_hosted,
            "vars": ctx.attr.vars,
        } | ({"web": ctx.attr.web.label.package + "/dist"} if ctx.attr.web else {}) |
          ({"beside": [service[ServiceInfo].launch.short_path for service in ctx.attr.beside]} if ctx.attr.beside else {}),
    }
    return _service(ctx, launch, [options] + bundle + ctx.files.web + ctx.files.migrations, beside = ctx.attr.beside)

_worker_service = rule(
    implementation = _worker_service_impl,
    attrs = _COMMON_ATTRS | {
        "beside": attr.label_list(providers = [ServiceInfo], doc = "The app's other Workers, which this one binds; Miniflare only."),
        "bundle": attr.label(mandatory = True, doc = "The production bundle: the app's :worker_bundle."),
        "config": attr.label(allow_single_file = [".toml"], mandatory = True),
        "migrations": attr.label_keyed_string_dict(allow_files = [".sql"], doc = "A D1 database's migrations to its binding."),
        "self_hosted": attr.bool(doc = "Whether workerd serves it by itself, as it would on the VPS."),
        "vars": attr.string_dict(doc = "Synthetic secrets and variables every test starts with."),
        "web": attr.label(doc = "The built web interface, served as the assets binding does."),
        "worker": attr.string(mandatory = True),
        "_options": attr.label(default = Label("//tools/service-kit:worker_options"), executable = True, cfg = "exec"),
    },
)

def worker_service(name, worker, bundle, config, app = "app.toml", **kwargs):
    """A service that runs as a Cloudflare Worker.

    Args:
      name: the target's name.
      worker: the Worker's name.
      bundle: the app's production bundle, `:worker_bundle` of worker_artifact.
      config: the app's wrangler.toml.
      app: the app's app.toml.
      **kwargs: `beside`, `migrations`, `self_hosted`, `vars`, `web`, `protos` and the common attributes.
    """
    _worker_service(name = name, app = app, bundle = bundle, config = config, testonly = True, worker = worker, **kwargs)

def _test_config_impl(ctx):
    out = ctx.actions.declare_file(ctx.label.name + ".mjs")

    # Found from where the test runs, not from this file: in the private checkout's tests the two are in different
    # repositories.
    ctx.actions.write(out, """import {{ resolve }} from 'node:path';
import {{ pathToFileURL }} from 'node:url';
const {{ serviceTests }} = await import(pathToFileURL(resolve('{}')).href);
export default serviceTests({});
""".format(
        ctx.file._config.short_path,
        json.encode({
            "service": ctx.attr.service[ServiceInfo].launch.short_path,
            "tests": [file.short_path for file in ctx.files.srcs],
        }),
    ))
    return [DefaultInfo(files = depset([out]), runfiles = ctx.runfiles(files = [out, ctx.file._config]))]

_test_config = rule(
    implementation = _test_config_impl,
    attrs = {
        "service": attr.label(providers = [ServiceInfo], mandatory = True),
        "srcs": attr.label_list(allow_files = [".ts"], mandatory = True),
        "_config": attr.label(default = Label("//tools/service-kit/testing:vitest_config"), allow_single_file = True),
    },
)

_LINT = Label("//tools/service-kit:eslint_config")

def _run_path(file):
    """Where a file of the calling package lies as a test sees it, also when the package is another repository's."""
    repository = native.repo_name()
    return ("../" + repository + "/" if repository else "") + native.package_name() + "/" + file

def typecheck_test(name, srcs, data):
    """Type checks test files with everything they import, without a tsconfig.json of their own.

    Args:
      name: the test's name.
      srcs: the files.
      data: libraries that hold them and what they import.
    """
    js_test(
        name = name,
        args = [_run_path(src) for src in srcs],
        data = data + [
            Label("//:node_modules/@typescript/native"),
            Label("//tools/bazel/js-deps:node_modules/@types/node"),
            Label("//tools/bazel/js-deps:node_modules/miniflare"),
            Label("//tools/bazel/js-deps:node_modules/vitest"),
            Label("//tools/config:worker_tsconfig_file"),
        ],
        entry_point = Label("//tools/service-kit/testing:typecheck"),
        include_transitive_types = True,
        include_types = True,
    )

def _checked(name, srcs, data, lint_srcs = []):
    typecheck_test(name = name + "_types", srcs = srcs, data = data)

    # A package of the private checkout is linted by its own repository's preset, from an eslint.config.js beside it.
    config = {"data": ["//:eslint_preset"], "source_root": "private"} if native.repo_name() else {"config": _LINT}
    eslint_test(name = name + "_lint", sources = srcs + lint_srcs, **config)

def service_fakes(name = "testing", srcs = ["index.ts"], deps = []):
    """`tools/<plugin>/testing/`: a plugin's fakes and ready fault tests, imported as `@ziyixi/service-test/<plugin>`.

    Args:
      name: the library.
      srcs: its files; index.ts is what the tests import.
      deps: the proto packages and libraries it uses besides the test library.
    """
    ts_source_library(
        name = name,
        srcs = srcs,
        visibility = ["//visibility:public"],
        deps = deps + [Label("//tools/service-kit/testing:lib")],
    )
    _checked(name, srcs, [":" + name])
    native.test_suite(name = "check", tests = [":" + name + "_lint", ":" + name + "_types"], visibility = ["//tools:__pkg__"])
    source_audit_files()

def service_test(name, service, srcs, also = {}, fakes = [], data = [], lint_srcs = [], size = "medium", tags = [], **kwargs):
    """Fault tests of a running service, one test per `serviceTest(...)` in the files; `:check` runs them with the type
    check and the lint of the files.

    Args:
      name: the test's name.
      service: a `vps_service` or `worker_service`.
      srcs: the test files (`*.fault.test.ts`).
      also: the same service run another way, by the suffix of its test: every test runs there as well.
      fakes: libraries of fakes, each `//tools/<name>/testing`, imported as `@ziyixi/service-test/<name>`.
      data: further files the tests read.
      lint_srcs: the helper files beside the tests; no other target lints them.
      size: the Bazel test size; a fault test must not wait for real timeouts, so it stays small.
      tags: further tags; every one of these tests also has the tag `service`.
      **kwargs: passed to the test rule.
    """
    ts_source_library(name = name + "_srcs", srcs = srcs, testonly = True)
    inputs = data + fakes + [":" + name + "_srcs", Label("//tools/service-kit/testing:lib")]
    tests = {name: service} | {name + "_" + suffix: other for suffix, other in also.items()}
    for test, run in tests.items():
        _test_config(name = test + "_config", service = run, srcs = srcs, testonly = True)
        vitest.vitest_test(
            name = test,
            args = ["run", "--config", "$(rootpath :{}_config)".format(test)],
            data = inputs + [
                run,
                ":" + test + "_config",
                Label("//tools/bazel/js-deps:node_modules/miniflare"),
                Label("//tools/bazel/js-deps:node_modules/vitest"),
            ],
            size = size,
            tags = ["service"] + tags,
            **kwargs
        )
    _checked(name, srcs, inputs + [service], lint_srcs)
    native.test_suite(
        name = "check",
        tests = [":" + test for test in tests] + [":" + name + "_lint", ":" + name + "_types"],
    )

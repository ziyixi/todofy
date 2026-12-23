"""An app opened to programs: whatever its page can do, a program with a key can do too (README.md).

    <app>/programs/BUILD.bazel     programs_api(protos = ["//proto/watch/ui/v1"])
    <app>/app.toml                 [plugins.programs], with the entrypoint and the access
    api/worker/src/BUILD.bazel     programs_catalog(name = "programs-catalog", apps = PLUGIN_APPS["programs"])
"""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@bazel_skylib//rules:build_test.bzl", "build_test")
load("//proto/bazel:codegen.bzl", "proto_image")
load("//tools/bazel:js.bzl", "ts_source_library")
load("//tools/service-kit:plugin.bzl", "service_plugin")

_READERS = ["//api:__subpackages__"]

def _table_impl(ctx):
    table = ctx.actions.args()
    table.add("table")
    table.add("--app", ctx.file.app)
    table.add("--image", ctx.file.image)
    table.add("--out", ctx.outputs.table)
    table.add("--needs", ctx.outputs.needs)
    table.add_all(ctx.attr.packages, before_each = "--package")
    table.add_all(ctx.attr.leave_out, before_each = "--leave-out")
    table.add_all(["%s=%s" % item for item in ctx.attr.alone.items()], before_each = "--alone")
    ctx.actions.run(
        executable = ctx.executable._compile_programs,
        arguments = [table],
        inputs = [ctx.file.app, ctx.file.image],
        outputs = [ctx.outputs.table, ctx.outputs.needs],
        mnemonic = "ProgramsTable",
    )
    stamps = []
    sources = [file for file in ctx.files.page if file.extension in ["ts", "tsx"]]
    if sources:
        stamp = ctx.actions.declare_file(ctx.label.name + ".page_ok")
        page = ctx.actions.args()
        page.add("page")
        page.add("--table", ctx.outputs.table)
        page.add("--stamp", stamp)
        page.add_all(sources)
        ctx.actions.run(
            executable = ctx.executable._compile_programs,
            arguments = [page],
            inputs = sources + [ctx.outputs.table],
            outputs = [stamp],
            mnemonic = "ProgramsPage",
            progress_message = "Checking that programs can do what the page of %{label} does",
        )
        stamps.append(stamp)
    return [DefaultInfo(files = depset([ctx.outputs.table, ctx.outputs.needs])), OutputGroupInfo(_validation = depset(stamps))]

# A rule of its own, so that an app's package runs the compiler without being able to depend on it.
_table = rule(
    implementation = _table_impl,
    attrs = {
        "alone": attr.string_dict(),
        "app": attr.label(allow_single_file = [".toml"], mandatory = True),
        "image": attr.label(allow_single_file = [".json"], mandatory = True),
        "leave_out": attr.string_list(),
        "needs": attr.output(mandatory = True),
        "packages": attr.string_list(mandatory = True),
        "page": attr.label_list(allow_files = True),
        "table": attr.output(mandatory = True),
        "_compile_programs": attr.label(default = "//tools/programs:compile_programs", cfg = "exec", executable = True),
    },
)

def _join_impl(ctx):
    arguments = ctx.actions.args()
    arguments.add("join")
    arguments.add_all(ctx.files.tables, before_each = "--table")
    arguments.add("--out", ctx.outputs.out)
    ctx.actions.run(
        executable = ctx.executable._compile_programs,
        arguments = [arguments],
        inputs = ctx.files.tables,
        outputs = [ctx.outputs.out],
        mnemonic = "ProgramsCatalog",
    )
    return [DefaultInfo(files = depset([ctx.outputs.out]))]

_join = rule(
    implementation = _join_impl,
    attrs = {
        "out": attr.output(mandatory = True),
        "tables": attr.label_list(allow_files = [".json"]),
        "_compile_programs": attr.label(default = "//tools/programs:compile_programs", cfg = "exec", executable = True),
    },
)

def _named(proto, methods):
    package = proto.removeprefix("//proto/").replace("/", ".")
    return package + "=" + ",".join(methods) if methods else package

def programs_api(protos, alone = {}, leave_out = [], only = {}, page = None, name = "programs"):
    """`<app>/programs/`: every method of the protos the app's page calls, open to programs.

    Args:
      protos: the packages whose services the page calls, such as "//proto/watch/ui/v1".
      alone: what each method does that deletes, spends, sends or operates, in one line of Chinese by its name: the owner
        gives each of them on its own and reads it there.
      leave_out: methods the app's entrypoint refuses whoever calls it, each with its reason beside it.
      only: for a package of another app whose service this app passes on in part, the methods it passes on.
      page: the page's sources, which are checked to call nothing else; the app's own `web/src` without it.
      name: the plugin's name, `[plugins.programs]` in app.toml.
    """
    app = native.package_name().split("/")[0]
    own = ["//" + app + ":__subpackages__"]
    proto_image(name = name + "_image", out = name + ".image.json", protos = [proto + ":proto" for proto in protos], sources = [])
    _table(
        name = name + "_table",
        alone = alone,
        app = "//%s:app.toml" % app,
        image = ":" + name + ".image.json",
        leave_out = leave_out,
        needs = name + ".needs.json",
        packages = [_named(proto, only.get(proto)) for proto in protos],
        page = [page or "//%s/web/src:application_sources_srcs" % app],
        table = name + ".json",
        visibility = _READERS,
    )
    build_test(name = name + "_table_test", targets = [":" + name + "_table"])

    # The app imports nothing: the app `api` reads the table.
    js_library(name = name, visibility = own)
    service_plugin(
        name = name,
        checks = [":" + name + "_table_test"],
        fakes = "//tools/programs/testing",
        needs = ":" + name + ".needs.json",
        visibility = own,
        without_proto = "the app calls nothing; its table is an api.catalog.v1.App, which the app `api` reads",
    )

def programs_catalog(name, apps, visibility = None):
    """The entry's side: `<name>.json`, the api.catalog.v1.Catalog with every app's table."""
    _join(
        name = name + "_json",
        out = name + ".json",
        tables = ["//%s/programs:programs.json" % app for app in sorted(apps)],
    )
    ts_source_library(name = name, srcs = [name + ".json"], visibility = visibility)

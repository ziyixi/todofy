"""The generated Go of a service: its proto's routes and clients, and its app.toml's dependencies.

Both are built like any source and never committed. docs/service-kit.md shows where a service uses them.
"""

load("@protobuf//bazel/common:proto_info.bzl", "ProtoInfo")
load("@rules_go//go:def.bzl", "GoInfo", "go_library")
load("//tools/service-kit:plugin.bzl", "plugin_part", "service_check")

def _go_service_source_impl(ctx):
    proto = ctx.attr.proto[ProtoInfo]
    if len(proto.direct_sources) != 1:
        fail("{} must hold the one proto file with the service".format(ctx.attr.proto.label))
    source = proto.direct_sources[0]
    root = proto.proto_source_root
    name = source.path.removeprefix(root + "/") if root != "." else source.path
    out = ctx.outputs.out
    ctx.actions.run(
        executable = ctx.executable._generator,
        inputs = proto.transitive_descriptor_sets,
        outputs = [out],
        arguments = [
            ctx.actions.args()
                .add("-proto", name)
                .add("-messages", ctx.attr.messages[GoInfo].importpath)
                .add("-importpath", ctx.attr.importpath)
                .add("-out", out)
                .add_all(proto.transitive_descriptor_sets),
        ],
        mnemonic = "GoServiceSource",
        progress_message = "Generating the Go service of %{label}",
    )
    return [DefaultInfo(files = depset([out]))]

_go_service_source = rule(
    implementation = _go_service_source_impl,
    attrs = {
        "importpath": attr.string(mandatory = True),
        "messages": attr.label(mandatory = True, providers = [GoInfo]),
        "out": attr.output(mandatory = True),
        "proto": attr.label(mandatory = True, providers = [ProtoInfo]),
        "_generator": attr.label(
            default = Label("//tools/service-kit/go-gen"),
            executable = True,
            cfg = "exec",
        ),
    },
)

def go_service_library(name, proto, importpath, **kwargs):
    """The server interface, routes and client of one proto package's services.

    Args:
      name: the go_library.
      proto: the package's directory label, such as "//proto/kvstore/v1".
      importpath: the import path; its last part is the Go package's name.
      **kwargs: passed to go_library.
    """
    _go_service_source(
        name = name + "_source",
        importpath = importpath,
        messages = proto + ":go",
        out = name + ".service.go",
        proto = proto + ":proto",
    )
    go_library(
        name = name,
        srcs = [name + ".service.go"],
        importpath = importpath,
        deps = [
            proto + ":go",
            Label("//packages/go-service"),
        ],
        **kwargs
    )

def go_service_declaration(name, app, importpath, plugins = [], **kwargs):
    """The app.toml's dependencies as Go values: `declared.Storage.Open(credential)`.

    The program imports it, so an app.toml that leaves out what the app or one of its plugins needs fails its build.

    Args:
      name: the go_library.
      app: the app.toml.
      importpath: the import path; its last part is the Go package's name.
      plugins: the plugins the app uses (docs/service-plugins.md); the code that calls one lists its `:<name>` in deps.
      **kwargs: passed to go_library.
    """
    service_check(name = name + "_check", app = app, needs = plugin_part(plugins, "_needs"))
    native.genrule(
        name = name + "_source",
        srcs = [
            app,
            ":" + name + "_check",
        ],
        outs = [name + ".declaration.go"],
        cmd = "$(execpath {tool}) $(execpath {app}) --go-package {package} --out $@".format(
            app = app,
            package = importpath.split("/")[-1],
            tool = Label("//tools/service-catalog:service_sections"),
        ),
        tools = [Label("//tools/service-catalog:service_sections")],
    )
    go_library(
        name = name,
        srcs = [name + ".declaration.go"],
        importpath = importpath,
        deps = [Label("//packages/go-service")],
        **kwargs
    )

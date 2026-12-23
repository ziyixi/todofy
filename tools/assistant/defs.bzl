"""An app's tools for the owner's assistant, declared and not written (README.md).

    <app>/assistant/BUILD.bazel          assistant_tools(proto = "//proto/watch/ui/v1")
    <app>/app.toml                       [plugins.assistant], with the entrypoint and the access
    personal-mcp/worker/src/BUILD.bazel  assistant_catalog(name = "assistant-catalog", apps = ..., skill = ...)
"""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@bazel_skylib//rules:build_test.bzl", "build_test")
load("//proto/bazel:codegen.bzl", "proto_image")
load("//tools/bazel:js.bzl", "ts_source_library")
load("//tools/service-kit:plugin.bzl", "service_plugin")

_READERS = ["//personal-mcp:__subpackages__"]

def _compile_impl(ctx):
    ctx.actions.run(
        executable = ctx.executable._compile_tools,
        arguments = [ctx.expand_location(argument) for argument in ctx.attr.arguments],
        inputs = ctx.files.srcs,
        outputs = ctx.outputs.outs,
        mnemonic = "AssistantTools",
    )
    return [DefaultInfo(files = depset(ctx.outputs.outs))]

# A rule of its own, so that an app's package runs the compiler without being able to depend on it.
_compile = rule(
    implementation = _compile_impl,
    attrs = {
        "arguments": attr.string_list(mandatory = True),
        "outs": attr.output_list(mandatory = True),
        "srcs": attr.label_list(allow_files = True, mandatory = True),
        "_compile_tools": attr.label(default = "//tools/assistant:compile_tools", cfg = "exec", executable = True),
    },
)

def assistant_tools(proto, name = "assistant"):
    """`<app>/assistant/`: tools.toml, and guide.md when the app's tools need more than their descriptions.

    Args:
      proto: the package of the service the tools call.
      name: the plugin's name, `[plugins.assistant]` in app.toml.
    """
    app = native.package_name().split("/")[0]
    guide = native.glob(["guide.md"], allow_empty = True)
    own = ["//" + app + ":__subpackages__"]
    proto_image(name = name + "_image", out = name + ".image.json", protos = [proto + ":proto"], sources = [])
    _compile(
        name = name + "_table",
        srcs = ["//%s:app.toml" % app, "tools.toml", ":" + name + ".image.json"] + guide,
        outs = ["tools.json", name + ".needs.json"],
        arguments = [
            "table",
            "--app=$(execpath //%s:app.toml)" % app,
            "--tools=$(execpath tools.toml)",
            "--image=$(execpath :%s.image.json)" % name,
            "--needs=$(execpath %s.needs.json)" % name,
            "--out=$(execpath tools.json)",
        ] + ["--guide=$(execpath %s)" % file for file in guide],
        visibility = _READERS,
    )
    build_test(name = name + "_table_test", targets = [":" + name + "_table"])

    # The app imports nothing: Personal MCP reads the table.
    js_library(name = name, visibility = own)
    service_plugin(
        name = name,
        checks = [":" + name + "_table_test"],
        needs = ":" + name + ".needs.json",
        visibility = own,
        without_proto = "the app calls nothing; its table is an assistant.tools.v1.ToolTable, which Personal MCP reads",
    )

def assistant_catalog(name, apps, skill, guides, visibility = None):
    """Personal MCP's side: `<name>.json`, the catalog and its separately served guide index."""
    tables = ["//%s/assistant:tools.json" % app for app in sorted(apps)]
    _compile(
        name = name + "_json",
        srcs = tables + [skill, guides],
        outs = [name + ".json", "assistant-guides.json"],
        arguments = ["join"] + ["--table=$(execpath %s)" % table for table in tables] + [
            "--skill=$(execpath %s)" % skill,
            "--guides=$(execpath %s)" % guides,
            "--guides-out=$(execpath assistant-guides.json)",
            "--out=$(execpath %s.json)" % name,
        ],
    )
    ts_source_library(name = name, srcs = [name + ".json", "assistant-guides.json"], visibility = visibility)

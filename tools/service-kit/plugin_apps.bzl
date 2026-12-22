"""Which apps use which plugin, read from their app.toml files while Bazel loads: `@plugin_apps//:apps.bzl`.

    load("@plugin_apps//:apps.bzl", "PLUGIN_APPS")

    assistant_catalog(tables = ["//%s/assistant:tools_json" % app for app in PLUGIN_APPS.get("assistant", [])])

A plugin that shows every app's part in one place (the assistant's tools, the status page) builds its labels from this
list and the path its README fixes, so an app joins or leaves with its own `[plugins.<id>]` and no line elsewhere.
"""

_HEADER = "[plugins."

def _plugin_apps_impl(repository_ctx):
    root = repository_ctx.path(repository_ctx.attr.root).dirname
    apps = {}
    for directory in sorted(root.readdir(watch = "yes"), key = lambda entry: entry.basename):
        manifest = directory.get_child("app.toml")
        if not directory.is_dir or not manifest.exists:
            continue
        for line in repository_ctx.read(manifest, watch = "yes").splitlines():
            # `[plugins.<id>]` alone; a plugin's own tables below it are `[plugins.<id>.<name>]`.
            if line.startswith(_HEADER) and "]" in line:
                plugin = line.removeprefix(_HEADER).split("]")[0]
                if "." not in plugin:
                    apps.setdefault(plugin, []).append(directory.basename)
    repository_ctx.file("BUILD.bazel", "")
    repository_ctx.file(
        "apps.bzl",
        "PLUGIN_APPS = %s\n" % json.encode_indent({name: apps[name] for name in sorted(apps)}, indent = "    "),
    )

plugin_apps = repository_rule(
    implementation = _plugin_apps_impl,
    attrs = {"root": attr.label(default = Label("//:MODULE.bazel"), doc = "A file at the repository's root.")},
    doc = "Declared once, in MODULE.bazel.",
    local = True,
)

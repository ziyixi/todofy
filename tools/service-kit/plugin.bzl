"""A plugin of the service framework: a feature more than one app uses, brought in with one line (docs/service-plugins.md).

A plugin is declared once, in its own package, or by a macro that generates code for each use:

    service_plugin(
        name = "ops-kit",
        proto = "//proto/ops/v1",
        code = "//packages/ops-kit/src:lib",
        needs = {"plugin": "status", "exports": ["Ops"]},
        fakes = "//tools/status/testing",
    )

and an app brings it in with `plugins = ["//packages/ops-kit"]`. The framework reads the four targets a
plugin always has, by their names, and knows no plugin: `:<name>` (the code), `:<name>_needs` (what it needs of the
service, as JSON), `:<name>_check` (its tests) and `:<name>_fakes` (its fakes and ready fault tests).
"""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@bazel_skylib//rules:write_file.bzl", "write_file")

# The plugins that are a workspace package too, which a Worker could name in its package.json and nowhere else.
WORKER_PLUGINS = ["backup-copy", "backup-kit", "edge-auth", "ops-kit", "settings-kit", "tracing", "worker-jobs"]

def _label(value):
    """A macro in another repository hands over a Label; its strings would mean a target of that repository."""
    return value if type(value) == "Label" else native.package_relative_label(value)

def service_plugin(name, needs, proto = None, without_proto = None, code = None, checks = [], fakes = None, visibility = None):
    """Declare a plugin's four targets.

    Args:
      name: the plugin's target; also one of the app's feature names when an app uses a plugin more than once.
      needs: what tools/service-catalog/service_check.py holds the app to: a dict, or the label of a JSON file with it.
      proto: the package of the plugin's interface, such as "//proto/common/operations/v1" (proto/README.md "Framework
        interfaces"); a Label where the plugin's macro is also called from the private repository. It is written and
        reviewed before the code.
      without_proto: why a plugin has no interface of its own; one of the two is required.
      code: the library the app imports; None when `:<name>` exists already.
      checks: tests of this use of the plugin; they join the app's own checks.
      fakes: the library with the plugin's fakes and ready fault tests (`//tools/<plugin>/testing`).
      visibility: who may bring it in.
    """
    if bool(proto) == bool(without_proto):
        fail("%s: name the proto package of its interface, or say why it has none (without_proto)" % name)
    if native.package_name() == "packages/" + name and native.glob(["package.json"], allow_empty = True) and name not in WORKER_PLUGINS:
        fail("%s: add it to WORKER_PLUGINS (tools/service-kit/plugin.bzl)" % name)
    if code:
        native.alias(name = name, actual = code, visibility = visibility)
    if type(needs) == "dict":
        write_file(name = name + "_needs", out = name + ".needs.json", content = [json.encode(needs), ""], visibility = visibility)
    else:
        native.alias(name = name + "_needs", actual = needs, visibility = visibility)
    js_library(name = name + "_fakes", testonly = True, deps = ([fakes] if fakes else []) + ([_label(proto).same_package_label("ts")] if proto else []), visibility = visibility)

    # An empty test_suite would mean every test of the package.
    native.test_suite(name = name + "_check", tags = [] if checks else ["none"], tests = checks, visibility = visibility)

def plugin_part(plugins, suffix):
    """The labels of one of the four targets of each plugin: "" (the code), "_needs", "_check" or "_fakes"."""
    labels = [_label(plugin) for plugin in plugins]
    return [label.same_package_label(label.name + suffix) for label in labels]

def use_plugins(plugins):
    """A Worker app's side, one target each for all its plugins: `:plugin_code`, `:plugin_needs`, `:plugin_fakes` and
    `:plugin_check`."""
    js_library(name = "plugin_code", deps = plugin_part(plugins, ""))
    native.filegroup(name = "plugin_needs", srcs = plugin_part(plugins, "_needs"))
    js_library(name = "plugin_fakes", testonly = True, deps = plugin_part(plugins, "") + plugin_part(plugins, "_fakes"))
    native.test_suite(name = "plugin_check", tags = [] if plugins else ["none"], tests = plugin_part(plugins, "_check"))

def _service_check_impl(ctx):
    out = ctx.actions.declare_file(ctx.label.name + ".ok")
    arguments = ctx.actions.args()
    arguments.add(ctx.file.app)
    inputs = [ctx.file.app] + ctx.files.needs
    bundles = [file for file in ctx.files.bundles if file.is_directory]
    arguments.add_all(ctx.files.configs, before_each = "--wrangler")
    arguments.add_all([bundle.path + "/index.js" for bundle in bundles], before_each = "--bundle")
    inputs.extend(ctx.files.configs + bundles)
    arguments.add_all(ctx.files.needs, before_each = "--needs")
    arguments.add_all(ctx.files.packages, before_each = "--package")
    arguments.add_all(ctx.files._worker_plugins, before_each = "--worker-plugin")
    inputs.extend(ctx.files.packages + ctx.files._worker_plugins)
    arguments.add("--out", out)
    ctx.actions.run(
        executable = ctx.executable._check,
        inputs = inputs,
        outputs = [out],
        arguments = [arguments],
        mnemonic = "ServiceCheck",
        progress_message = "Checking the declaration of %{label}",
    )

    # No file of its own, so whatever depends on it stays the same; Bazel still runs the check for each of them.
    return [DefaultInfo(files = depset()), OutputGroupInfo(_validation = depset([out]))]

_service_check = rule(
    implementation = _service_check_impl,
    attrs = {
        "app": attr.label(allow_single_file = [".toml"], mandatory = True),
        "bundles": attr.label_list(doc = "The :worker_bundle of each of the app's Workers, whose exports are checked."),
        "configs": attr.label_list(allow_files = [".toml"], doc = "The wrangler.toml of each of the app's Workers."),
        "needs": attr.label_list(allow_files = True, doc = "The `:<plugin>_needs` of each plugin."),
        "packages": attr.label_list(allow_files = [".json"], doc = "The package.json of each of the app's Workers."),
        "_worker_plugins": attr.label_list(default = [Label("//packages/%s:%s_needs" % (name, name)) for name in WORKER_PLUGINS]),
        "_check": attr.label(default = Label("//tools/service-catalog:service_check"), executable = True, cfg = "exec"),
    },
    doc = "Fails the build of whatever depends on it when app.toml leaves out what the app or one of its plugins needs.",
)

def service_check(name, bundle = None, config = None, bundles = [], configs = [], **kwargs):
    """Fails the build of whatever depends on it when app.toml leaves out what the app or one of its plugins needs.

    Args:
      name: the target's name.
      bundle: the :worker_bundle of an app with one Worker.
      config: the wrangler.toml of an app with one Worker.
      bundles: the :worker_bundle of each of the app's Workers.
      configs: the wrangler.toml of each of the app's Workers.
      **kwargs: `app`, `needs`, `packages` and the common attributes.
    """
    _service_check(
        name = name,
        bundles = bundles + ([bundle] if bundle else []),
        configs = configs + ([config] if config else []),
        **kwargs
    )

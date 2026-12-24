"""Playwright tests with the declared browser archive and the application's real configuration."""

load("@aspect_rules_js//js:defs.bzl", "js_test")
load("//tools/bazel:paths.bzl", "module_path", "project_path", "relative_path", "source_label")

def _browser_toolchain_impl(ctx):
    return [platform_common.ToolchainInfo(browser = struct(
        files = depset(ctx.files.files),
        executable = ctx.file.executable,
        playwright_version = ctx.attr.playwright_version,
    ))]

browser_toolchain = rule(
    implementation = _browser_toolchain_impl,
    attrs = {
        "files": attr.label_list(allow_files = True, mandatory = True),
        "executable": attr.label(allow_single_file = True, mandatory = True),
        "playwright_version": attr.string(mandatory = True),
    },
)

def _setup_impl(ctx):
    browser = ctx.toolchains["//tools/bazel/browser:toolchain_type"].browser
    bootstrap = ctx.actions.declare_file(ctx.label.name + "_bootstrap.mjs")
    config = ctx.actions.declare_file(ctx.label.name + "_config.mjs")
    registry_root = browser.executable.short_path.rsplit("/", 3)[0]

    # Tasks links its packages beside its runfiles. Another repository's package links resolve only in the output
    # tree, so the generic test loads Playwright from the real location of this bootstrap there.
    require_base = "import.meta.url" if ctx.attr.tasks_server else "realpathSync(new URL(import.meta.url))"
    cli = "'@playwright/test/cli'" if ctx.attr.tasks_server else "pathToFileURL(require.resolve('@playwright/test/cli')).href"
    ctx.actions.write(bootstrap, """import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';%s
const require = createRequire(%s);
if (require('@playwright/test/package.json').version !== %s) {
  throw new Error('Update the browser archive pins alongside the locked Playwright version');
}
if (!process.env.TEST_SRCDIR || !process.env.TEST_WORKSPACE) {
  throw new Error('Run this browser target with bazel test');
}
// Set the registry before loading Playwright, including direct persistent-context launches in specs.
process.env.PLAYWRIGHT_BROWSERS_PATH = resolve(process.env.TEST_SRCDIR, process.env.TEST_WORKSPACE, %s);
const specArg = process.argv.indexOf(%s);
if (specArg < 0) throw new Error('Missing declared Playwright spec argument');
process.argv[specArg] = realpathSync(process.argv[specArg])%s;
await import(%s);
""" % (
        "" if ctx.attr.tasks_server else "\nimport { pathToFileURL } from 'node:url';",
        require_base,
        json.encode(browser.playwright_version),
        json.encode(registry_root),
        json.encode(ctx.attr.spec),
        # Playwright reads the argument as a pattern; an external repository's path holds `+`.
        "" if ctx.attr.tasks_server else ".replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')",
        cli,
    ))
    ctx.actions.write(config, """import original from %s;
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
if (!process.env.TEST_UNDECLARED_OUTPUTS_DIR) throw new Error('Missing Bazel test output directory');
export default {
  ...original,
  // Playwright's discovery skips runfiles symlinks; select the same declared files in the output tree.
  testDir: resolve(dirname(realpathSync(%s)), original.testDir),
  outputDir: resolve(process.env.TEST_UNDECLARED_OUTPUTS_DIR, 'playwright'),%s
};
""" % (
        json.encode(module_path(ctx.file.config.short_path, ctx.label.package)),
        json.encode(relative_path(ctx.file.config.short_path, ctx.attr.project)),
        """
  webServer: {
    ...original.webServer,
    cwd: original.webServer?.cwd ?? process.cwd(),
    command: JSON.stringify(process.execPath) + ' ' + JSON.stringify('../worker/test/runtime/dev-server.ts'),
  },""" if ctx.attr.tasks_server else "",
    ))
    return [DefaultInfo(
        files = depset([bootstrap]),
        runfiles = ctx.runfiles(files = [bootstrap, config], transitive_files = browser.files),
    )]

_playwright_setup = rule(
    implementation = _setup_impl,
    attrs = {
        "spec": attr.string(mandatory = True),
        "project": attr.string(mandatory = True),
        "config": attr.label(mandatory = True, allow_single_file = True),
        # Tasks starts its synthetic Worker and D1; other projects keep their config's own server, if any.
        "tasks_server": attr.bool(default = True),
    },
    toolchains = ["//tools/bazel/browser:toolchain_type"],
)

def tasks_browser_test(name, spec, data = [], project = None, config = None, **kwargs):
    project = native.package_name() if project == None else project
    config = source_label(config or ("//" + project + ":playwright.config.ts"))
    spec_label = source_label(spec)
    spec_path = project_path(spec, project)
    config_path = relative_path(native.package_name() + "/" + name + "_setup_config.mjs", project)
    _playwright_setup(name = name + "_setup", spec = spec_path, config = config, project = project)
    js_test(
        name = name,
        entry_point = ":" + name + "_setup",
        args = ["test", spec_path, "--config", config_path],
        chdir = project,
        data = data + [spec_label, config, "//" + project + ":node_modules/@playwright/test", ":" + name + "_setup"],
        size = "large",
        # Node's TS loader must see the package symlink's canonical path outside node_modules.
        patch_node_fs = False,
        # The original synthetic server and browser fixtures share fixed local ports.
        tags = ["browser", "exclusive"],
        **kwargs
    )

def browser_test(name, spec, config, playwright, data = [], project = None, tags = [], **kwargs):
    """A Playwright test of any project with the declared Chromium archive and its own config.

    Unlike tasks_browser_test it starts no server. A spec serves its built files and a synthetic API itself (for
    example with `page.route`), so the test needs no port and runs wherever the browser archive does. `playwright`
    is the project's link of the locked `@playwright/test` (with `@axe-core/playwright` in `data` when the spec
    checks accessibility); both come from the shared JS dependency importer. Traces and reports go to test outputs.
    CI's runners get the OS libraries that archive needs from .github/actions/browser-packages.
    A repository outside this module loads it the same way, with labels relative to its own BUILD file.
    """
    project = native.package_name() if project == None else project
    config_label = source_label(config)
    spec_label = source_label(spec)
    spec_path = project_path(spec, project)
    config_path = relative_path(native.package_name() + "/" + name + "_setup_config.mjs", project)
    _playwright_setup(name = name + "_setup", spec = spec_path, config = config_label, project = project, tasks_server = False)
    js_test(
        name = name,
        entry_point = ":" + name + "_setup",
        args = ["test", spec_path, "--config", config_path],
        chdir = project,
        data = data + [spec_label, config_label, playwright, ":" + name + "_setup"],
        size = "large",
        # Node's TS loader must see the package symlink's canonical path outside node_modules.
        patch_node_fs = False,
        tags = ["browser"] + tags,
        **kwargs
    )

def _shared_check(name, spec, spec_files, playwright_config, config, bundle, tags, **kwargs):
    """One spec of tools/ui-check on an app's built web UI, with the answers in its ui_check.json."""
    project = "tools/ui-check"
    config_path = relative_path(native.package_name() + "/" + name + "_setup_config.mjs", project)
    _playwright_setup(
        name = name + "_setup",
        spec = spec,
        config = playwright_config,
        project = project,
        tasks_server = False,
    )
    js_test(
        name = name,
        entry_point = ":" + name + "_setup",
        args = ["test", spec, "--config", config_path],
        chdir = project,
        data = [
            config,
            bundle,
            ":" + name + "_setup",
            "//:node_modules/@axe-core/playwright",
            "//:node_modules/@playwright/test",
            playwright_config,
            spec_files,
        ],
        env = {
            "UI_CHECK_CONFIG": "$(rootpath %s)" % config,
            "UI_CHECK_DIST": "$(rootpath %s)" % bundle,
        },
        size = "large",
        # Node's loader must see the package symlinks' canonical paths outside node_modules.
        patch_node_fs = False,
        tags = ["browser"] + tags,
        **kwargs
    )

def ui_check(name = "ui_check", config = "ui_check.json", bundle = ":bundle", tags = [], **kwargs):
    """The shared browser check of a built web UI (rule UI in tools/rules/rules.toml).

    Runs tools/ui-check/ui.spec.mjs in the declared Chromium over the pages `config` names, serving `bundle` (the
    web_package's Vite output directory) and the config's synthetic API answers: axe, sideways scroll, page and console
    errors and unanswered requests, at 1440 px and 390 px. ui.spec.mjs documents the config's fields.

    Args:
      name: the test's name.
      config: the app's ui_check.json.
      bundle: the built UI's output directory.
      tags: more test tags (`browser` is always set).
      **kwargs: passed to js_test.
    """
    _shared_check(
        name = name,
        spec = "ui.spec.mjs",
        spec_files = "//tools/ui-check:spec",
        playwright_config = "//tools/ui-check:playwright_config",
        config = config,
        bundle = bundle,
        tags = tags,
        **kwargs
    )

def open_check(name = "open_check", config = "ui_check.json", bundle = ":bundle", tags = [], **kwargs):
    """The browser check of a page that opens from the device with kept answers (packages/offline-shell).

    Runs tools/ui-check/open.spec.mjs in the declared Chromium on the first page `config` names, with the service worker
    of `bundle`: other answers, a failed read, a new release and a login that ran out leave the page as it is and where it
    is scrolled to.

    Args:
      name: the test's name.
      config: the app's ui_check.json.
      bundle: the built UI's output directory.
      tags: more test tags (`browser` is always set).
      **kwargs: passed to js_test.
    """
    _shared_check(
        name = name,
        spec = "open.spec.mjs",
        spec_files = "//tools/ui-check:open_spec",
        playwright_config = "//tools/ui-check:open_config",
        config = config,
        bundle = bundle,
        tags = tags,
        **kwargs
    )

"""Run the locked ESLint CLI over exact child-owned source files."""

load("@aspect_rules_js//js:defs.bzl", "js_test")
load("@npm//:eslint/package_json.bzl", _root_eslint = "bin")
load("//tools/bazel:paths.bzl", "relative_path", "source_label")

# The shared presets (tools/config/eslint.mjs) and the packages they import: in every lint's inputs, so an
# eslint.config.js is one preset call and a new app needs no extra data.
_PRESET = Label("//tools/config:eslint_preset")

# The root .prettierrc.yaml, .prettierignore and Prettier: every lint also checks its files' formatting.
_PRETTIER = [Label("//:prettier_config"), Label("//:node_modules/prettier")]

def _eslint_inputs_impl(ctx):
    files = sorted({relative_path(file.short_path, ctx.attr.project): True for file in ctx.files.sources}.keys())
    args = ["--config", relative_path(ctx.file.config.short_path, ctx.attr.project)] + ctx.attr.args
    ctx.actions.write(ctx.outputs.out, json.encode({"args": args, "files": files, "format": ctx.attr.format}))
    return [DefaultInfo(files = depset([ctx.outputs.out]))]

_eslint_inputs = rule(
    implementation = _eslint_inputs_impl,
    attrs = {
        "sources": attr.label_list(allow_files = True),
        "args": attr.string_list(),
        "config": attr.label(mandatory = True, allow_single_file = True),
        "format": attr.bool(default = True),
        "project": attr.string(mandatory = True),
    },
    outputs = {"out": "%{name}.json"},
)

def eslint_test(name, sources, runner = None, config = "eslint.config.js", data = [], args = [], project = None, format = True, **kwargs):
    """Expand declared source groups and invoke the original CLI binary.

    `runner` is a package's `eslint.eslint_binary`; by default the repository root's, so a package needs no lint
    packages of its own. The package's eslint-suppressions.json, when it has one, freezes old findings
    (run-eslint.mjs says how to write and shrink it). With `format` (the default), the test also fails when Prettier
    with the root .prettierrc.yaml would reformat one of the files (but those .prettierignore names); only the website,
    which has its own format test, turns it off.
    """
    runner = runner or _root_eslint.eslint_binary
    project = native.package_name() if project == None else project
    config = source_label(config)
    sources = [source_label(source) for source in sources]
    _eslint_inputs(
        name = name + "_inputs",
        sources = sources,
        project = project,
        config = config,
        args = args,
        format = format,
        testonly = True,
    )
    runner(
        name = name + "_cli",
        chdir = project,
        data = {Label(source_label(item)): True for item in sources + [config] + data}.keys() + [_PRESET] + native.glob(
            ["eslint-suppressions.json"],
            allow_empty = True,
        ),
        include_types = kwargs.get("include_types", True),
        include_transitive_types = kwargs.get("include_transitive_types", True),
        patch_node_fs = kwargs.get("patch_node_fs", True),
        testonly = True,
        visibility = ["//visibility:private"],
    )
    kwargs.setdefault("include_types", True)
    kwargs.setdefault("include_transitive_types", True)
    kwargs.setdefault("size", "large")
    tags = ["lint"] + kwargs.pop("tags", [])
    js_test(
        name = name,
        entry_point = "//tools/bazel/lint:run_eslint",
        args = ["$(rootpath :" + name + "_inputs)", "$(rootpath :" + name + "_cli)"],
        chdir = project,
        data = [":" + name + "_inputs", ":" + name + "_cli"] + (_PRETTIER if format else []),
        tags = tags,
        **kwargs
    )

def package_lint(deps, name = "lint", **kwargs):
    """Lint a shared package under //packages with its eslint.config.js (a call of a tools/config/eslint.mjs preset).

    The lint reads the package's src and test files and its root *.ts (the Vitest configuration), with the type check's
    inputs so the typed rules see the types tsc sees. ESLint is the repository root's, so a package needs no lint
    packages of its own.

    Args:
      name: the test's name.
      deps: the type check's npm packages and workspace links (the deps of the package's `:types`).
      **kwargs: passed to eslint_test.
    """
    package = "//" + native.package_name()
    eslint_test(
        name = name,
        data = deps + native.glob(["package.json", "tsconfig*.json"]),
        sources = [package + "/src:typecheck_sources", package + "/test:typecheck_sources"] + native.glob(
            ["*.ts"],
            allow_empty = True,
        ),
        **kwargs
    )

def scripts_lint(name = "lint", **kwargs):
    """Lint the scripts of this package and its plain subdirectories (deploy scripts, owner tools, their tests).

    The package's eslint.config.js calls the `scripts` preset of tools/config/eslint.mjs (no type information).

    Args:
      name: the test's name.
      **kwargs: passed to eslint_test.
    """
    sources = native.glob(["**/*.js", "**/*.cjs", "**/*.mjs", "**/*.ts", "**/*.mts"], allow_empty = True)
    if not sources:
        fail("scripts_lint: no scripts in " + native.package_name())
    eslint_test(
        name = name,
        sources = sources,
        **kwargs
    )

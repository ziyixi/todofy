"""Files that complement the existing pinned Python container base."""

def _runtime_tree_impl(ctx):
    output = ctx.actions.declare_directory(ctx.label.name)
    args = ctx.actions.args()
    args.add("--base", ctx.file.base.path)
    args.add("--service", ctx.attr.service)
    args.add("--out", output.path)
    ctx.actions.run(
        executable = ctx.executable._tool,
        arguments = [args],
        inputs = [ctx.file.base],
        outputs = [output],
        mnemonic = "PythonImageRuntime",
    )
    return [DefaultInfo(files = depset([output]))]

python_runtime_tree = rule(
    implementation = _runtime_tree_impl,
    attrs = {
        "base": attr.label(allow_single_file = True, mandatory = True),
        "service": attr.string(mandatory = True),
        "_tool": attr.label(default = Label("//tools/bazel/images:runtime_tree"), executable = True, cfg = "exec"),
    },
)

def _identity(ctx, extra, inputs):
    tree = ctx.actions.declare_directory(ctx.label.name)
    labels = ctx.actions.declare_file(ctx.label.name + ".labels")
    args = ctx.actions.args()
    args.add("--status", ctx.info_file)
    for flag, value in extra.items():
        args.add(flag, value)
    args.add("--out", tree.path)
    args.add("--labels", labels)
    ctx.actions.run(
        executable = ctx.executable._tool,
        arguments = [args],
        inputs = [ctx.info_file] + inputs,
        outputs = [tree, labels],
        mnemonic = "PythonImageIdentity",
    )
    return [
        DefaultInfo(files = depset([tree])),
        OutputGroupInfo(labels = depset([labels])),
    ]

def _image_identity_impl(ctx):
    return _identity(ctx, {
        "--application": ctx.attr.application,
        "--build-info": ctx.attr.build_info,
        "--caller": ctx.attr.caller,
        "--profile": ctx.file._profile,
        "--resources": ctx.file._resources,
    }, [ctx.file._profile, ctx.file._resources])

image_identity = rule(
    doc = "The image's `build-info.json`: its source commit, and the Access application whose callers its listener admits.",
    implementation = _image_identity_impl,
    attrs = {
        "application": attr.string(mandatory = True, doc = "The key of its audience in config/resources.toml `access_audiences`."),
        "build_info": attr.string(mandatory = True, doc = "The file's path in the image, without the leading slash."),
        "caller": attr.string(mandatory = True, values = ["identity", "service"], doc = "Who calls: the owner's login, or a service token."),
        "_profile": attr.label(default = Label("//config:cloud.toml"), allow_single_file = True),
        "_resources": attr.label(default = Label("//config:resources.toml"), allow_single_file = True),
        "_tool": attr.label(default = Label("//tools/bazel/images:image_identity"), executable = True, cfg = "exec"),
    },
)

def _platform_image_identity_impl(ctx):
    return _identity(ctx, {}, [])

platform_image_identity = rule(
    implementation = _platform_image_identity_impl,
    attrs = {
        "_tool": attr.label(default = Label("//tools/bazel/images:platform_identity"), executable = True, cfg = "exec"),
    },
)

"""Render the existing public VPS bootstrap bundle with declared inputs."""

def _bootstrap_bundle_impl(ctx):
    sources = ctx.attr.srcs[DefaultInfo].files.to_list()
    manifest = ctx.actions.declare_file(ctx.label.name + ".inputs.json")
    images = ctx.actions.declare_file(ctx.label.name + ".images.json")
    output = ctx.actions.declare_directory(ctx.label.name)
    ctx.actions.write(manifest, json.encode(sorted([source.short_path for source in sources])))
    ctx.actions.write(images, json.encode({
        "newsletter": ctx.var.get("TODOFY_NEWSLETTER_IMAGE", ""),
        "platform": ctx.var.get("TODOFY_PLATFORM_IMAGE", ""),
        "codex-gateway": ctx.var.get("TODOFY_CODEX_GATEWAY_IMAGE", ""),
        "kv-store": ctx.var.get("TODOFY_KV_STORE_IMAGE", ""),
    }))
    args = ctx.actions.args()
    args.add("--manifest", manifest)
    args.add("--images", images)
    args.add("--status", ctx.info_file)
    args.add("--kubectl", ctx.executable._kubectl)
    args.add("--connector-upgrade", ctx.file.connector_upgrade)
    args.add("--host-agent", ctx.file.host_agent)
    args.add_all(ctx.files.host_agent_units, before_each = "--host-agent-unit")
    args.add("--trust-policy", ctx.file.trust_policy)
    # The commit's place on main's first-parent chain (contracts/host-converge-v1 "Intent"): CI's main build passes
    # `git rev-list --count --first-parent HEAD`; without the define the bundle carries the sentinel 0, which no host
    # agent accepts.
    args.add("--sequence", ctx.var.get("TODOFY_BUNDLE_SEQUENCE", ""))
    args.add("--out", output.path)
    agent_inputs = [ctx.file.host_agent, ctx.file.trust_policy] + ctx.files.host_agent_units
    ctx.actions.run(
        executable = ctx.executable._tool,
        arguments = [args],
        inputs = depset(sources + [manifest, images, ctx.info_file, ctx.file.connector_upgrade] + agent_inputs),
        tools = [ctx.attr._kubectl[DefaultInfo].files_to_run],
        outputs = [output],
        mnemonic = "VpsBootstrapBundle",
    )
    return [DefaultInfo(files = depset([output]))]

bootstrap_bundle = rule(
    implementation = _bootstrap_bundle_impl,
    attrs = {
        "srcs": attr.label(mandatory = True),
        # The host connector's upgrade helper, a static linux-amd64 binary (installer/connector-upgrade).
        "connector_upgrade": attr.label(mandatory = True, allow_single_file = True),
        # Root's host converge agent, a static linux-amd64 binary (installer/host-agent), its three units
        # (units/host-converge.*) and the trust policy it installs (trust-policy.json).
        "host_agent": attr.label(mandatory = True, allow_single_file = True),
        "host_agent_units": attr.label(mandatory = True, allow_files = True),
        "trust_policy": attr.label(mandatory = True, allow_single_file = [".json"]),
        "_tool": attr.label(default = Label("//tools/bazel/python:bootstrap_bundle_tool"), executable = True, cfg = "exec"),
        "_kubectl": attr.label(default = Label("//tools/bazel/images:kubectl"), executable = True, cfg = "exec"),
    },
)

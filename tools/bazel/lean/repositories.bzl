"""The official Lean 4 toolchain (Linux x86-64/arm64 and macOS arm64/x86-64), trimmed to what checking needs.

The Lean contracts under contracts/ and a private application's rules library import only the core library (Init), so
the repository keeps the `lean` binary, its shared libraries and Init's compiled modules with their compiler IR, and
drops the rest of the 3 GB toolchain (Lake, the compiler's own libraries, the C toolchain). The IR (about 20 MB) is
what lets `lean` compile a definition that reuses one of Init's specializations, and run a contract's exporter with
`lean --run`; without it such a definition fails with "has no executable code".

Version and archive digests live once in tools/bazel/lean/toolchain.json, copied into @lean_toolchain//:toolchain.json
so other packages and the private repository can verify their pins against the same source without adding public
visibility in the parent tree.
"""

def _host_key(ctx):
    os_name = ctx.os.name.lower()
    arch = ctx.os.arch.lower()
    if "linux" in os_name:
        if arch in ("amd64", "x86_64"):
            return "linux_x86_64"
        if arch in ("aarch64", "arm64"):
            return "linux_aarch64"
    elif "mac" in os_name or "darwin" in os_name:
        if arch in ("aarch64", "arm64"):
            return "darwin_aarch64"
        if arch in ("amd64", "x86_64"):
            return "darwin_x86_64"
    return None

def _is_shared_lib(name):
    return (name.endswith(".so") or ".so." in name or name.endswith(".dylib")) and not name.startswith("libLake")

def _lean_toolchain_impl(ctx):
    manifest_text = ctx.read(ctx.attr.manifest)
    manifest = json.decode(manifest_text)
    key = ctx.attr.platform if ctx.attr.platform else _host_key(ctx)
    if key == None or key not in manifest["archives"]:
        fail("unsupported host/platform for Lean toolchain: platform={} os={} arch={}".format(ctx.attr.platform, ctx.os.name, ctx.os.arch))
    archive = manifest["archives"][key]
    ctx.download_and_extract(
        url = archive["url"],
        sha256 = archive["sha256"],
        stripPrefix = archive["strip_prefix"],
    )
    for entry in ctx.path("bin").readdir():
        if entry.basename != "lean":
            ctx.delete(entry)
    for entry in ctx.path("lib/lean").readdir():
        name = entry.basename
        if not (name == "Init" or name.startswith("Init.olean") or name.startswith("Init.ir") or _is_shared_lib(name)):
            ctx.delete(entry)
    for entry in ctx.path("lib").readdir():
        name = entry.basename
        if name != "lean" and not _is_shared_lib(name):
            ctx.delete(entry)
    for name in ["include", "share", "src"]:
        ctx.delete(name)

    # Init keeps its compiled modules (.olean with its .private and .server parts) and their IR (.ir, .ir.sig): no
    # sources or editor indexes.
    result = ctx.execute([
        "find",
        "lib/lean/Init",
        "-type",
        "f",
        "!",
        "-name",
        "*.olean*",
        "!",
        "-name",
        "*.ir*",
        "-delete",
    ])
    if result.return_code != 0:
        fail("trimming the Lean toolchain failed: " + result.stderr)
    ctx.file("toolchain.json", manifest_text)
    ctx.file("BUILD.bazel", """package(default_visibility = ["//visibility:public"])
exports_files(["bin/lean", "toolchain.json"])
filegroup(name = "files", srcs = glob(["bin/**", "lib/**"]))
filegroup(name = "lib_files", srcs = glob(["lib/**"]))
config_setting(
    name = "linux_x86_64",
    constraint_values = ["@platforms//os:linux", "@platforms//cpu:x86_64"],
)
config_setting(
    name = "linux_aarch64",
    constraint_values = ["@platforms//os:linux", "@platforms//cpu:aarch64"],
)
config_setting(
    name = "macos_aarch64",
    constraint_values = ["@platforms//os:macos", "@platforms//cpu:aarch64"],
)
config_setting(
    name = "macos_x86_64",
    constraint_values = ["@platforms//os:macos", "@platforms//cpu:x86_64"],
)
""")

    # The archive's digest is pinned, so Bazel may keep the trimmed copy in its repository contents cache: unpacking
    # the whole toolchain again takes about 20 s in every fresh workspace, each CI planning job included.
    return ctx.repo_metadata(reproducible = True)

lean_toolchain = repository_rule(
    implementation = _lean_toolchain_impl,
    attrs = {
        "manifest": attr.label(default = Label("//tools/bazel/lean:toolchain.json")),
        "platform": attr.string(default = ""),
    },
)

"""The official Lean 4 toolchain for Linux x86-64, trimmed to what checking a proof file needs.

A private application's rules library is plain Lean that imports only the core library (Init), so the repository
keeps the `lean` binary, its shared libraries and Init's compiled modules, and drops the rest of the 3 GB
toolchain (Lake, the compiler's own libraries, the C toolchain).
"""

_VERSION = "4.36.0"
_SHA256 = "2b7ab1ed8b92d2e6abfaf41344823b510064dbc9c0260cac73eb496ab2dea6eb"

def _lean_toolchain_impl(ctx):
    ctx.download_and_extract(
        url = "https://releases.lean-lang.org/lean4/v{0}/lean-{0}-linux.tar.zst".format(_VERSION),
        sha256 = _SHA256,
        stripPrefix = "lean-{}-linux".format(_VERSION),
    )
    for entry in ctx.path("bin").readdir():
        if entry.basename != "lean":
            ctx.delete(entry)
    for entry in ctx.path("lib/lean").readdir():
        name = entry.basename
        shared = name.endswith(".so") and not name.startswith("libLake")
        if not (name == "Init" or name.startswith("Init.olean") or shared):
            ctx.delete(entry)
    for entry in ctx.path("lib").readdir():
        if entry.basename != "lean":
            ctx.delete(entry)
    for name in ["include", "share", "src"]:
        ctx.delete(name)

    # Init keeps only its compiled modules (.olean with its .private and .server parts): no sources or IR.
    result = ctx.execute(["find", "lib/lean/Init", "-type", "f", "!", "-name", "*.olean*", "-delete"])
    if result.return_code != 0:
        fail("trimming the Lean toolchain failed: " + result.stderr)
    ctx.file("BUILD.bazel", """package(default_visibility = ["//visibility:public"])
exports_files(["bin/lean"])
filegroup(name = "files", srcs = glob(["bin/**", "lib/**"]))
""")

lean_toolchain = repository_rule(implementation = _lean_toolchain_impl)

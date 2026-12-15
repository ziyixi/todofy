"""Official Chromium headless-shell archives paired with locked Playwright 1.66.0."""

_ARCHIVES = {
    "mac_arm64": struct(
        platform = "mac-arm64",
        sha256 = "b3d3f679305164de15141ae6d47ee77684aeaf27df18385e0e511601e38ca3da",
    ),
    "linux_amd64": struct(
        platform = "linux64",
        sha256 = "0809928b7d89fff5fbb0f135afd93b950be8d4260631eda83f9ab7bda23e5e2b",
    ),
}

def _chromium_archive_impl(ctx):
    archive = _ARCHIVES[ctx.attr.platform]
    directory = "chrome-headless-shell-" + archive.platform
    ctx.download_and_extract(
        url = "https://cdn.playwright.dev/builds/cft/160.0.8195.19/" + archive.platform + "/" + directory + ".zip",
        sha256 = archive.sha256,
        output = "chromium_headless_shell-1259",
    )
    executable = "chromium_headless_shell-1259/" + directory + "/chrome-headless-shell"
    ctx.file("BUILD.bazel", """package(default_visibility = ["//visibility:public"])
exports_files([%r])
filegroup(name = "files", srcs = glob(["chromium_headless_shell-1259/**"]))
""" % executable)

chromium_archive = repository_rule(
    implementation = _chromium_archive_impl,
    attrs = {"platform": attr.string(mandatory = True, values = _ARCHIVES.keys())},
)

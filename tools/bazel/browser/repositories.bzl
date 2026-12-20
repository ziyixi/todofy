"""Official Chromium headless-shell archives paired with locked Playwright 1.66.1."""

_ARCHIVES = {
    "mac_arm64": struct(
        platform = "mac-arm64",
        sha256 = "e83e1a940a6cda44cdc72a07c85da0452997723018761cf560de28cb7d3535c7",
    ),
    "linux_amd64": struct(
        platform = "linux64",
        sha256 = "5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430",
    ),
}

def _chromium_archive_impl(ctx):
    archive = _ARCHIVES[ctx.attr.platform]
    directory = "chrome-headless-shell-" + archive.platform
    ctx.download_and_extract(
        url = "https://cdn.playwright.dev/builds/cft/161.0.8219.4/" + archive.platform + "/" + directory + ".zip",
        sha256 = archive.sha256,
        output = "chromium_headless_shell-1260",
    )
    executable = "chromium_headless_shell-1260/" + directory + "/chrome-headless-shell"
    ctx.file("BUILD.bazel", """package(default_visibility = ["//visibility:public"])
exports_files([%r])
filegroup(name = "files", srcs = glob(["chromium_headless_shell-1260/**"]))
""" % executable)

chromium_archive = repository_rule(
    implementation = _chromium_archive_impl,
    attrs = {"platform": attr.string(mandatory = True, values = _ARCHIVES.keys())},
)

"""Ubuntu 24.04's AppArmor compiler and policy includes for the offline test."""

def _apparmor_archive_impl(ctx):
    url = "https://snapshot.ubuntu.com/ubuntu/20261201T000000Z/pool/main/a/apparmor/apparmor_4.0.1really4.0.1-0ubuntu0.24.04.9_amd64.deb"
    ctx.download_and_extract(url = url, sha256 = ctx.attr.sha256)
    ctx.extract("data.tar.zst")
    ctx.file("BUILD.bazel", """
filegroup(
    name = "parser",
    srcs = ["sbin/apparmor_parser"],
    data = ["etc/apparmor/parser.conf"] + glob([
        "etc/apparmor.d/abi/*",
        "etc/apparmor.d/abstractions/**",
        "etc/apparmor.d/tunables/**",
    ]),
    visibility = ["@@//platform:__pkg__"],
)
""")

apparmor_archive = repository_rule(
    implementation = _apparmor_archive_impl,
    attrs = {"sha256": attr.string(mandatory = True)},
)

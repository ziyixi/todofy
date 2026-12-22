"""The common Wrangler dry-run and Cloudflare release archive layout."""

load("@aspect_rules_js//js:defs.bzl", "js_run_binary")
load("@bazel_lib//lib:copy_to_directory.bzl", "copy_to_directory")
load("@rules_pkg//pkg:mappings.bzl", "pkg_filegroup", "pkg_files", "strip_prefix")
load("@rules_pkg//pkg:tar.bzl", "pkg_tar")

def wrangler_release_outdir(name, bundle, outdir):
    """Copy the Wrangler `--outdir` that `bundle` writes, at workspace path `outdir`, without its README.md.

    Wrangler writes a README.md that names the build time into every outdir. A release archive leaves it out, so one
    code tree builds one archive (tools/cloud-release/artifact.py names Worker archives by that tree). Only the
    outdir's own README.md is left out; the bundle itself, which budget tests read, keeps it.
    """
    copy_to_directory(
        name = name,
        srcs = [bundle],
        root_paths = [outdir],
        exclude_srcs_patterns = ["README.md"],
    )

def worker_artifact(name, srcs, tool, config = ":config", web = None, web_prefix = "web/dist", tools = [], args = [], visibility = None, bundle_visibility = None, directory = "", parts = [], files_only = False):
    """Build the existing Worker/config/UI tarball from explicit application inputs.

    `tools` are prebuilt release-step scripts, packaged at their path in this package (for example tools/x.mjs).

    The archive is laid out as the app's directory is. An app with a second Worker names that Worker's files in `parts`:
    the second Worker's own call, with `files_only`, declares them instead of an archive, under its `directory` there.
    """
    bundle_kwargs = {"visibility": bundle_visibility} if bundle_visibility != None else {}
    under = directory + "/" if directory else ""
    js_run_binary(
        name = "worker_bundle",
        srcs = srcs,
        args = ["deploy", "--dry-run", "--config", "wrangler.toml", "--outdir", "worker_bundle"] + args,
        chdir = native.package_name(),
        env = {"CI": "true", "WRANGLER_SEND_METRICS": "false"},
        include_transitive_types = True,
        include_types = True,
        out_dirs = ["worker_bundle"],
        tool = tool,
        **bundle_kwargs
    )
    wrangler_release_outdir(
        name = "worker_release_bundle",
        bundle = ":worker_bundle",
        outdir = native.package_name() + "/worker_bundle",
    )
    pkg_files(
        name = "worker_files",
        srcs = [":worker_release_bundle"],
        prefix = under + "worker",
        strip_prefix = strip_prefix.from_pkg("worker_release_bundle"),
    )
    pkg_files(
        name = "config_files",
        srcs = [config],
        prefix = directory,
        strip_prefix = strip_prefix.from_pkg(),
    )
    files = [":config_files", ":worker_files"]
    if tools:
        pkg_files(
            name = "tool_files",
            srcs = tools,
            prefix = directory,
            strip_prefix = strip_prefix.from_pkg(),
        )
        files.append(":tool_files")
    if web != None:
        pkg_files(
            name = "web_files",
            srcs = [web],
            prefix = web_prefix,
            strip_prefix = strip_prefix.from_root(Label(web).package + "/dist"),
        )
        files = [":config_files", ":web_files", ":worker_files"] + ([":tool_files"] if tools else [])
    archive_kwargs = {"visibility": visibility} if visibility != None else {}
    if files_only:
        pkg_filegroup(name = name, srcs = files, **archive_kwargs)
        return
    pkg_tar(
        name = name,
        srcs = files + parts,
        extension = "tar.gz",
        stamp = 0,
        **archive_kwargs
    )

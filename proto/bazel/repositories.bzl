"""The exact Google APIs sources already pinned by proto/buf.lock."""

_GOOGLEAPIS_ARCHIVES = {
    "8ac61b9e502343289c8c42b17aa5b245": struct(
        sha256 = "c92ebdf67edc41d38bfdb07878a9e03ad3e68641e4cffa5e33088cd2d38d4bd7",
        digest = "b5:0318e73c2dec49c5742f0c119642a5cb7fcd9e2d5200a2b478bc1efd93f7aaa06d5431f5e1e5713095101fc990b026a806fa429af80432ec8d1ceefbe07bb817",
    ),
}

_GOOGLE = {
    "google/api/annotations.proto": ["google/api/http.proto", "google/protobuf/descriptor.proto"],
    "google/api/client.proto": ["google/api/launch_stage.proto", "google/protobuf/descriptor.proto", "google/protobuf/duration.proto"],
    "google/api/field_behavior.proto": ["google/protobuf/descriptor.proto"],
    "google/api/field_info.proto": ["google/protobuf/descriptor.proto"],
    "google/api/http.proto": [],
    "google/api/launch_stage.proto": [],
    "google/api/resource.proto": ["google/protobuf/descriptor.proto"],
    "google/rpc/code.proto": [],
    "google/rpc/error_details.proto": ["google/protobuf/duration.proto"],
    "google/rpc/status.proto": ["google/protobuf/any.proto"],
}

def _name(path):
    return path.removesuffix(".proto").replace("/", "_") + "_proto"

def _googleapis_impl(repository_ctx):
    lock = repository_ctx.path(repository_ctx.attr.buf_lock)

    # Reading the label's contents makes lock changes invalidate the fetched repository.
    repository_ctx.read(lock)
    system = "darwin" if repository_ctx.os.name == "mac os x" else repository_ctx.os.name
    architecture = {"aarch64": "arm64", "arm64": "arm64", "x86_64": "amd64", "amd64": "amd64"}.get(repository_ctx.os.arch)
    platform = system + "_" + (architecture or "unsupported")
    attribute = "_yq_" + platform
    if not hasattr(repository_ctx.attr, attribute):
        fail("buf.lock validation does not support host platform " + platform)
    yq = repository_ctx.path(getattr(repository_ctx.attr, attribute))
    result = repository_ctx.execute([yq, "-o=json", ".", lock])
    if result.return_code:
        fail("Could not parse the authoritative buf.lock: " + result.stderr)
    config = json.decode(result.stdout)
    modules = [dep for dep in config.get("deps", []) if dep.get("name") == "buf.build/googleapis/googleapis"]
    if config.get("version") != "v2" or len(modules) != 1:
        fail("buf.lock must contain one v2 googleapis dependency")
    commit = modules[0].get("commit")
    archive = _GOOGLEAPIS_ARCHIVES.get(commit)
    if archive == None or modules[0].get("digest") != archive.digest:
        fail("buf.lock googleapis commit/digest has no matching pinned archive SHA-256; update proto/bazel/repositories.bzl with the verified archive")
    repository_ctx.download_and_extract(
        url = "https://buf.build/googleapis/googleapis/archive/" + commit + ".tar.gz",
        sha256 = archive.sha256,
    )
    lines = [
        'load("@protobuf//bazel:proto_library.bzl", "proto_library")',
        'package(default_visibility = ["//visibility:public"])',
    ]
    for path, imports in _GOOGLE.items():
        deps = [
            "@protobuf//:" + imported.removesuffix(".proto").split("/")[-1] + "_proto" if imported.startswith("google/protobuf/") else ":" + _name(imported)
            for imported in imports
        ]
        lines.append("proto_library(name = %r, srcs = [%r], deps = %r)" % (_name(path), path, deps))
    repository_ctx.file("BUILD.bazel", "\n".join(lines) + "\n")

googleapis_repository = repository_rule(
    implementation = _googleapis_impl,
    attrs = {
        "buf_lock": attr.label(default = "//proto:buf.lock", allow_single_file = True),
        "_yq_darwin_arm64": attr.label(default = "@yq_darwin_arm64//:yq", allow_single_file = True),
        "_yq_darwin_amd64": attr.label(default = "@yq_darwin_amd64//:yq", allow_single_file = True),
        "_yq_linux_amd64": attr.label(default = "@yq_linux_amd64//:yq", allow_single_file = True),
        "_yq_linux_arm64": attr.label(default = "@yq_linux_arm64//:yq", allow_single_file = True),
    },
)

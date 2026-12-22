"""The targets of each proto package, made from its one entry in packages.bzl."""

load("@aspect_rules_js//js:defs.bzl", "js_library")
load("@protobuf//bazel:proto_library.bzl", "proto_library")
load("@rules_go//proto:def.bzl", "go_proto_library")
load("@rules_python//python:defs.bzl", "py_library")
load("//proto/bazel:codegen.bzl", "python_namespace", "python_proto_library", "ts_proto_library")
load("//proto/bazel:packages.bzl", "API_PACKAGES", "api_target")
load("//tools/bazel/audit:audit_files.bzl", "source_audit_files")

# What an interface may import from Google (../README.md): there for every package, so an import needs no edit here.
_GOOGLE = ["annotations", "client", "field_behavior", "field_info", "resource"]
_WELL_KNOWN = ["descriptor", "empty", "field_mask", "timestamp"]

# An interface is for every service, a private one too.
_VISIBILITY = ["//visibility:public"]

# The package the runtime's own tests speak: no application gets its Python.
_TEST = "prototest/v1"

# Google's own packages as TypeScript: target to (file, what it imports).
_GOOGLE_TS = {
    "google_api_annotations": ("google/api/annotations", ["google_api_http"]),
    "google_api_client": ("google/api/client", ["google_api_launch_stage"]),
    "google_api_field_behavior": ("google/api/field_behavior", []),
    "google_api_field_info": ("google/api/field_info", []),
    "google_api_http": ("google/api/http", []),
    "google_api_launch_stage": ("google/api/launch_stage", []),
    "google_api_resource": ("google/api/resource", []),
    "google_rpc_code": ("google/rpc/code", []),
    "google_rpc_error_details": ("google/rpc/error_details", []),
    "google_rpc_status": ("google/rpc/status", []),
}

def api_package():
    """`proto/<package>/`: the descriptors and the names every language's code goes by."""
    package = native.package_name().removeprefix("proto/")
    api = API_PACKAGES[package]
    sources = [file + ".proto" for file in api.files]
    proto_library(
        name = "proto",
        srcs = sources,
        strip_import_prefix = "/proto",
        visibility = _VISIBILITY,
        deps = ["//proto/" + name + ":proto" for name in api.imports] +
               ["@googleapis//:google_api_%s_proto" % name for name in _GOOGLE] +
               ["@protobuf//:%s_proto" % name for name in _WELL_KNOWN],
    )
    native.alias(name = "ts", actual = "//proto/ts:" + api_target(package, "ts"), visibility = _VISIBILITY)
    if api.python:
        native.alias(
            name = "python",
            actual = "//proto/python/src/ziyixi_proto:" + api_target(package, "py"),
            visibility = _VISIBILITY,
        )
    if api.go:
        go_proto_library(
            name = "go",
            importpath = "github.com/ziyixi/todofy/proto/" + package,
            proto = ":proto",
            visibility = _VISIBILITY,
            deps = ["//proto/" + name + ":go" for name in api.imports] +
                   ["@org_golang_google_genproto_googleapis_api//annotations"],
        )
    native.exports_files(sources)
    source_audit_files()

def api_typescript(name):
    """`proto/ts/`: the TypeScript of every package, and all of it as `name`."""
    protobuf = ":node_modules/@bufbuild/protobuf"
    for target, (file, imports) in _GOOGLE_TS.items():
        ts_proto_library(
            name = target + "_ts",
            outs = [file + "_pb.ts"],
            proto_package = file.rsplit("/", 1)[0].replace("/", "."),
            protos = ["@googleapis//:%s_proto" % target],
            sources = [file + ".proto"],
            deps = [":" + other + "_ts" for other in imports] + [protobuf],
        )
    for package, api in API_PACKAGES.items():
        suffixes = ["_pb.ts"] + (["_wire.ts"] if api.wire else [])
        ts_proto_library(
            name = api_target(package, "ts"),
            outs = [package + "/" + file + suffix for file in api.files for suffix in suffixes],
            proto_package = package.replace("/", "."),
            protos = ["//proto/" + package + ":proto"],
            sources = [package + "/" + file + ".proto" for file in api.files],
            deps = [":" + api_target(other, "ts") for other in api.imports] +
                   [":google_api_%s_ts" % google for google in _GOOGLE] +
                   ([":wire-json"] if api.wire else []) + [protobuf],
        )
    js_library(
        name = name,
        deps = [":runtime"] + [":" + target + "_ts" for target in _GOOGLE_TS] + [":" + api_target(package, "ts") for package in API_PACKAGES],
    )

def api_python(name, namespace):
    """`proto/python/src/ziyixi_proto/`: the Python of the packages that ask for it, their package files as `namespace`."""
    packages = {package: api for package, api in API_PACKAGES.items() if api.python}
    for package, api in packages.items():
        python_proto_library(
            name = api_target(package, "py"),
            srcs = [":test_namespace"] if package == _TEST else [],
            outs = [package + "/" + file + "_pb.py" for file in api.files],
            proto_package = package.replace("/", "."),
            protos = ["//proto/" + package + ":proto"],
            sources = [package + "/" + file + ".proto" for file in api.files],
            deps = [":runtime"] + [":" + api_target(other, "py") for other in api.imports if other in packages],
        )
    python_namespace(name = namespace, paths = _directories([package for package in packages if package != _TEST]))
    python_namespace(name = "test_namespace", paths = _directories([_TEST]))
    py_library(name = name, deps = [":" + api_target(package, "py") for package in packages if package != _TEST])

def _directories(packages):
    parts = [package.split("/") for package in packages]
    return sorted({"/".join(part[:end]): True for part in parts for end in range(1, len(part) + 1)})

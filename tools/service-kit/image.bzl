"""The image of a service on the VPS, and what CI and Deploy read of it.

`service_image` is for every service, whatever its image holds; `go_service_image` also makes the image of a Go program,
and `python_service_image` (python_image.bzl) that of a Python one.
"""

load("@rules_oci//oci:defs.bzl", "oci_image", "oci_load")
load("@rules_pkg//pkg:mappings.bzl", "REMOVE_BASE_DIRECTORY", "pkg_attributes", "pkg_files", "pkg_mkdirs")
load("@rules_pkg//pkg:tar.bzl", "pkg_tar")
load("//tools/bazel/images:images.bzl", "image_identity")
load("//tools/bazel/python:container_test.bzl", "container_image_test")

_LINUX = ["@platforms//os:linux", "@platforms//cpu:x86_64"]
_USER = 10001

def service_image(name, image = ":image", probe_sources = [], release_inputs = []):
    """The release of an image: `:<app>` is its archive, `:release` what a change to releases the app, `:container_test`
    the check of the loaded image.

    Args:
      name: the app's name, which is its directory's.
      image: the oci_image.
      probe_sources: files `container_test` runs beside the image.
      release_inputs: files outside the image and the service's manifests that its release reads.
    """
    oci_load(
        name = "image_load",
        image = image,
        repo_tags = ["todofy-%s:bazel" % name],
        tags = ["manual"],
    )
    native.filegroup(
        name = "image_tar",
        srcs = [":image_load"],
        output_group = "tarball",
        tags = ["manual"],
    )
    native.alias(
        name = name,
        actual = ":image_tar",
        tags = ["manual"],
        visibility = ["//:__pkg__"],
    )
    native.filegroup(
        name = "release",
        srcs = [
            ":" + name,
            "//.github/actions:build-image/action.yml",
            "//.github/actions:publish-image/action.yml",
            "//tools/container-release:release_inputs",
            "//tools/flux-release:%s_deployment_inputs" % name.replace("-", "_"),
        ] + release_inputs,
        tags = [
            "artifact://{0}:{0}".format(name),
            "release:image:" + name,
        ],
        visibility = ["//:__pkg__"],
    )
    native.filegroup(
        name = "container_probe_inputs",
        srcs = probe_sources,
    )
    container_image_test(
        name = "container_test",
        service = name,
        sources = ":container_probe_inputs",
    )

def go_service_image(name, binary, env = {}, ports = [8080], release_inputs = []):
    """The image of a Go program that calls `goservice.Main` (packages/go-service), and its release (service_image).

    The image holds the program, its home directory and its identity: the commit it was built from and its Access
    policy, which `goservice.BuildInfoPath` finds. It runs as its own user, without a shell. `container_test` runs the
    program's `identity` and `probe` commands in the image, without a network and with a read-only file system.

    Args:
      name: the app's name, which is its directory's.
      binary: the static go_binary, named like the app.
      env: more environment variables.
      ports: the ports it listens on.
      release_inputs: files outside the image and the service's manifests that its release reads.
    """
    pkg_files(
        name = "image_binary_files",
        srcs = [binary],
        attributes = pkg_attributes(mode = "0755"),
        prefix = "opt/" + name,
        tags = ["manual"],
    )
    pkg_tar(
        name = "image_binary_layer",
        srcs = [":image_binary_files"],
        tags = ["manual"],
    )
    pkg_mkdirs(
        name = "image_home",
        attributes = pkg_attributes(gid = _USER, mode = "0755", uid = _USER),
        dirs = ["home/" + name],
        tags = ["manual"],
    )
    pkg_tar(
        name = "image_home_layer",
        srcs = [":image_home"],
        tags = ["manual"],
    )
    image_identity(
        name = "image_identity",
        application = name,
        build_info = "opt/%s/build-info.json" % name,
        caller = "service",
        tags = ["manual"],
    )
    pkg_files(
        name = "image_identity_files",
        srcs = [":image_identity"],
        renames = {":image_identity": REMOVE_BASE_DIRECTORY},
        tags = ["manual"],
    )
    pkg_tar(
        name = "image_identity_layer",
        srcs = [":image_identity_files"],
        tags = ["manual"],
    )
    native.filegroup(
        name = "image_labels",
        srcs = [":image_identity"],
        output_group = "labels",
        tags = ["manual"],
    )
    oci_image(
        name = "image",
        base = "@distroless_static_linux_amd64",
        entrypoint = ["/opt/{0}/{0}".format(name)],
        env = {"HOME": "/home/" + name, "TMPDIR": "/tmp"} | env,
        exposed_ports = [str(port) for port in ports],
        labels = ":image_labels",
        tags = ["manual"],
        target_compatible_with = _LINUX,
        # The identity comes last: a new commit alone changes no other layer.
        tars = [
            ":image_home_layer",
            ":image_binary_layer",
            ":image_identity_layer",
        ],
        user = "{0}:{0}".format(_USER),
        workdir = "/opt/" + name,
    )
    service_image(name = name, release_inputs = release_inputs)

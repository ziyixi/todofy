"""`python_service_image`: the image of a Python program on the VPS, and its release (image.bzl)."""

load("@bazel_skylib//rules:write_file.bzl", "write_file")
load("@rules_oci//oci:defs.bzl", "oci_image")
load("@rules_pkg//pkg:mappings.bzl", "REMOVE_BASE_DIRECTORY", "pkg_attributes", "pkg_files", "pkg_mkdirs", "strip_prefix")
load("@rules_pkg//pkg:tar.bzl", "pkg_tar")
load("@rules_python//python:packaging.bzl", "py_package")
load("@rules_python//python:pip.bzl", "whl_filegroup")
load("//tools/bazel/images:images.bzl", "image_identity", "python_runtime_tree")
load("//tools/service-kit:image.bzl", "service_image")
load("//tools/service-kit:plugin.bzl", "plugin_part", "service_check")

_MANUAL = ["manual"]
_LINUX = ["@platforms//os:linux", "@platforms//cpu:x86_64"]
_USER = "10001:10001"

def _layer(name, tree, prefix = None):
    """One layer that holds a generated directory's files."""
    pkg_files(
        name = name + "_files",
        srcs = [tree],
        prefix = prefix,
        renames = {tree: REMOVE_BASE_DIRECTORY},
        tags = _MANUAL,
    )
    pkg_tar(name = name + "_layer", srcs = [":" + name + "_files"], tags = _MANUAL)

def python_service_image(
        name,
        library,
        application,
        caller,
        entrypoint,
        build_info = None,
        cmd = None,
        console_scripts = {},
        directories = [],
        env = {},
        executables = [],
        layers = [],
        plugins = [],
        ports = ["8080"],
        probe_sources = [],
        sources = [],
        wheels = {}):
    """The image of a Python program, `:image`, and its release (service_image).

    The program lives in /opt/<name>: a virtual environment with the locked dependencies, its own code either installed
    there from wheels or unpacked beside it, and what commit it is. It runs as the user 10001, called <name>.

    Args:
      name: the service.
      library: the program with everything it imports.
      application: its Access application, a key of config/resources.toml `access_audiences`.
      caller: who calls it through Access: `identity` (the owner) or `service` (a service token).
      entrypoint: the command.
      build_info: where in the image build-info.json goes; /opt/<name>/build-info.json by default.
      cmd: the command's default arguments.
      console_scripts: programs of the virtual environment, by name, each `module:function`.
      directories: directories the program may write to, besides its home.
      env: variables besides those every Python image sets.
      executables: prefixes in site-packages whose files are programs.
      layers: further layers, such as fonts.
      plugins: the plugins the program uses (docs/service-plugins.md); its release does not build while app.toml leaves
        out what one of them needs. The code that calls one lists its `:<name>` in deps.
      ports: what it listens on.
      probe_sources: files `container_test` runs beside the image.
      sources: import roots of this repository that are unpacked into /opt/<name>/app, on the import path.
      wheels: wheels that are installed into the virtual environment, by a short name; each has its own layer, since two
        unpacked wheels mapped onto one directory in one layer keep only one of them.
    """
    home = "opt/" + name
    packages = home + "/.venv/lib/python3.14/site-packages"

    # What changes least comes first: the runtime, the dependencies, the shared wheels, then the program itself.
    python_runtime_tree(name = "image_runtime", base = "@python_base_linux_amd64", service = name, tags = _MANUAL)
    pkg_files(
        name = "image_runtime_files",
        srcs = [":image_runtime"],
        renames = {":image_runtime": REMOVE_BASE_DIRECTORY},
        tags = _MANUAL,
    )
    pkg_mkdirs(
        name = "image_directories",
        attributes = pkg_attributes(gid = 10001, mode = "0755", uid = 10001),
        dirs = ["home/" + name] + directories,
        tags = _MANUAL,
    )
    scripts = []
    for script, target in console_scripts.items():
        module, function = target.split(":")
        write_file(
            name = "image_script_" + script,
            out = "image_scripts/" + script,
            content = [
                "#!/{}/.venv/bin/python".format(home),
                "from {} import {}".format(module, function),
                "",
                "raise SystemExit({}())".format(function),
                "",
            ],
            tags = _MANUAL,
        )
        scripts.append(":image_script_" + script)
    pkg_files(
        name = "image_scripts",
        srcs = scripts,
        attributes = pkg_attributes(mode = "0755"),
        prefix = home + "/.venv/bin",
        tags = _MANUAL,
    )
    pkg_tar(
        name = "image_runtime_layer",
        srcs = [":image_directories", ":image_runtime_files", ":image_scripts"],
        symlinks = {
            home + "/.venv/bin/python": "/usr/local/bin/python3.14",
            home + "/.venv/bin/python3": "python",
            home + "/.venv/bin/python3.14": "python",
        },
        tags = _MANUAL,
    )

    py_package(name = "image_dependencies", packages = ["site-packages"], tags = _MANUAL, deps = [library])
    dependencies = [("dependencies", None)]
    if executables:
        py_package(
            name = "image_programs",
            packages = ["site-packages/" + prefix for prefix in executables],
            tags = _MANUAL,
            deps = [library],
        )
        dependencies.append(("programs", "0755"))
    for part, mode in dependencies:
        pkg_files(
            name = "image_{}_files".format(part),
            srcs = [":image_" + part],
            attributes = pkg_attributes(mode = mode) if mode else None,
            excludes = [":image_programs"] if executables and not mode else [],
            prefix = packages,
            strip_prefix = strip_prefix.from_root("site-packages"),
            tags = _MANUAL,
        )
    pkg_tar(
        name = "image_dependencies_layer",
        srcs = [":image_{}_files".format(part) for part, _ in dependencies],
        tags = _MANUAL,
    )

    for wheel, label in wheels.items():
        whl_filegroup(name = "image_{}_wheel".format(wheel), tags = _MANUAL, whl = label)
        _layer("image_{}_wheel".format(wheel), ":image_{}_wheel".format(wheel), prefix = packages)

    unpacked = []
    for number, root in enumerate(sources):
        source = "image_source_{}".format(number)
        py_package(name = source, packages = [root], tags = _MANUAL, deps = [library])
        pkg_files(
            name = source + "_files",
            srcs = [":" + source],
            prefix = home + "/app",
            strip_prefix = strip_prefix.from_root(root),
            tags = _MANUAL,
        )
        unpacked.append(":" + source + "_files")
    if unpacked:
        pkg_tar(name = "image_source_layer", srcs = unpacked, tags = _MANUAL)

    image_identity(
        name = "image_identity",
        application = application,
        build_info = build_info or home + "/build-info.json",
        caller = caller,
        tags = _MANUAL,
    )
    _layer("image_identity", ":image_identity")
    native.filegroup(name = "image_labels", srcs = [":image_identity"], output_group = "labels", tags = _MANUAL)

    oci_image(
        name = "image",
        base = "@python_base_linux_amd64",
        cmd = cmd,
        entrypoint = entrypoint,
        env = {
            "PYTHONUNBUFFERED": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "PATH": "/{}/.venv/bin:$PATH".format(home),
            "HOME": "/home/" + name,
        } | ({"PYTHONPATH": "/{}/app".format(home)} if sources else {}) | env,
        exposed_ports = ports,
        labels = ":image_labels",
        tags = _MANUAL,
        target_compatible_with = _LINUX,
        tars = [":image_runtime_layer"] + layers + [":image_dependencies_layer"] +
               [":image_{}_wheel_layer".format(wheel) for wheel in wheels] +
               ([":image_source_layer"] if unpacked else []) +
               [":image_identity_layer"],
        user = _USER,
        workdir = "/" + home,
    )
    service_check(name = "declaration", app = "app.toml", needs = plugin_part(plugins, "_needs"))
    service_image(name = name, probe_sources = probe_sources, release_inputs = [":declaration"])

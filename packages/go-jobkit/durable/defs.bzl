"""The `jobs` plugin of the service framework for a Go service on the VPS (docs/jobs.md, docs/service-plugins.md)."""

load("@rules_go//go:def.bzl", "go_library")
load("//tools/service-kit:plugin.bzl", "service_plugin")

def go_service_jobs(name, app, importpath, visibility = None):
    """The `[[jobs]]` of an app.toml as a Go package: the declarations, and the interface that does their work.

    The service lists the target in the `plugins` of its go_service_declaration, writes `[plugins.jobs]` in its app.toml
    and calls `durable.Main(args, jobs.Declared, jobs.Bind(handlers), options)` for its `job` command.

    Args:
      name: the go_library, and the plugin.
      app: the app.toml.
      importpath: the import path; its last part is the Go package's name.
      visibility: who may use it.
    """
    native.genrule(
        name = name + "_source",
        srcs = [app],
        outs = [name + ".jobs.go"],
        cmd = "$(execpath {tool}) $< {package} > $@".format(
            package = importpath.split("/")[-1],
            tool = Label("//tools/service-catalog:scheduled_jobs_cli"),
        ),
        tools = [Label("//tools/service-catalog:scheduled_jobs_cli")],
    )
    go_library(
        name = name,
        srcs = [name + ".jobs.go"],
        importpath = importpath,
        visibility = visibility,
        deps = [Label("//packages/go-jobkit/durable")],
    )
    service_plugin(
        name = name,
        needs = {"plugin": "jobs"},
        proto = Label("//proto/common/jobs/v1"),
        visibility = visibility,
    )

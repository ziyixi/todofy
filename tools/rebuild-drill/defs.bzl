"""The rebuild drill (README.md) over a set of Workers and apps, as a test: `//tools/rebuild-drill:drill` has the public
apps, and the private repository runs the same drill for its own.

    rebuild_drill(
        name = "drill",
        apps = glob(["apps/*.ts"]),
        data = [":lib"],
        services = [Label("//tools/rebuild-drill:account"), "//<app>/faults:service"],
    )
"""

load("@npm//tools/bazel/js-deps:vitest/package_json.bzl", vitest = "bin")

def rebuild_drill(name, services, apps, data = [], env = {}, **kwargs):
    """Loses an account with these Workers and brings it back, with what these apps had in it.

    Args:
      name: the test's name.
      services: the account's Workers, as their own fault tests run them: `worker_service` targets, or filegroups of
        them. `:account` holds the public ones, without which no copy reaches Dropbox.
      apps: the files with the apps (`AppRebuild` in src/account.ts) that the drill fills, brings back and compares.
      data: what those files import and the programs they run.
      env: further variables, such as the paths of those programs.
      **kwargs: passed to the test rule.
    """
    vitest.vitest_test(
        name = name,
        testonly = True,
        args = [
            "run",
            "--config",
            "$(rootpath {})".format(Label(":vitest.config.mjs")),
        ],
        data = data + apps + services + [
            Label(":lib"),
            Label(":vitest.config.mjs"),
            Label("//tools/bazel/js-deps:node_modules/miniflare"),
            Label("//tools/bazel/js-deps:node_modules/vitest"),
            Label("//tools/service-kit/testing:vitest_config"),
        ],
        env = {
            "REBUILD_APPS": " ".join(["$(rootpath {})".format(app) for app in apps]),
            "REBUILD_LAUNCHES": " ".join(["$(rootpaths {})".format(service) for service in services]),
        } | env,
        size = "large",
        tags = ["workerd"],
        **kwargs
    )

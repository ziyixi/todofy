# Service plugins

A plugin is a feature that two or more services use (a second backup copy, the owner's login, a model call, scheduled
jobs), brought in with one line. The [service kit](service-kit.md) knows no plugin by name. Adding one to an app, or
taking it out, changes that app's own files and nothing else (a second copy also gets the app's file in the
[rebuild drill](../tools/rebuild-drill/README.md)). Business logic is never a plugin, and plugins do not
import each other: the app passes one's result to the other. The one exception is
[`packages/backup-kit`](../packages/backup-kit/README.md#the-whole-backup-backuphost), whose entry points `/host`,
`/store` and `/d1-store` join `backup`, `second_copy` and `status` for the apps that use all three.

## Use one

1. `app.toml` says so, with the plugin's own settings if it has any:

   ```toml
   [plugins.second_copy]
   ```

   and declares what the plugin needs, such as the [dependency](service-kit.md#calling-another-service) it calls.
2. The build file brings it in: `plugins = ["//packages/backup-copy"]` in `worker_sources`, in a Go program's
   `go_service_declaration`, or in a Python program's `python_service_image`. Code that imports a Go or Python plugin
   also lists it in its `deps`; a Worker lists the package in `package.json`.
3. The app calls it where it needs it.
4. The generated lists follow: `pnpm install --lockfile-only`, `python3 tools/service-catalog/catalog.py` and
   `python3 tools/service-catalog/rebuild_order.py --write`.

Its tests join the app's checks and its fakes the app's fault tests. The release does not build while the build file and
app.toml name different plugins, while something the plugin needs is missing, or while a Worker's `package.json` names a
plugin's package and the app does not use the plugin; the message says what. The few apps that import such a package for
its code alone stand with their reason in `WITHOUT_PLUGIN`
([`service_check.py`](../tools/service-catalog/service_check.py)).

A generated catalog reads who uses a plugin without a list of apps: `PLUGIN_APPS` in `@plugin_apps//:apps.bzl` maps each
plugin to the apps in this repository whose app.toml names it.

| Plugin | Package | What an app gets |
| --- | --- | --- |
| `login` | [`packages/edge-auth`](../packages/edge-auth/README.md) | The owner's login and the checks before a change |
| `status` | [`packages/ops-kit`](../packages/ops-kit/README.md) | Its entrypoint `Ops`: health, counters and operations for Home |
| `backup` | [`packages/backup-kit`](../packages/backup-kit/README.md) | A daily backup of its rows into its own bucket, restorable |
| `second_copy` | [`packages/backup-copy`](../packages/backup-copy/README.md) | A second copy of its backup in Dropbox |
| `tracing` | [`packages/tracing`](../packages/tracing/README.md), Go [`packages/go-tracing`](../packages/go-tracing/README.md), Python [`packages/py-tracing`](../packages/py-tracing/README.md) | Its requests and jobs, step by step, on Home's page 请求追踪 |
| `ai` | [`packages/ai-kit`](../packages/ai-kit/README.md) | A model call from one file: prompt, model, output form, test questions |
| `jobs` | [`packages/worker-jobs`](../packages/worker-jobs/README.md), Go [`packages/go-jobkit`](../packages/go-jobkit/README.md) | [Timed and long work](jobs.md), which goes on where it stopped |
| `settings` | [`packages/settings-kit`](../packages/settings-kit/README.md) | [Values that reach it apart from its releases](ci-cd.md#settings), read while it runs |
| `assistant` | [`tools/assistant`](../tools/assistant/README.md) | Its functions as tools of the owner's assistant |
| `programs` | [`tools/programs`](../tools/programs/README.md) | Everything its page can do, for programs that the owner gave a key |

## Write one

The proto comes first: write the plugin's interface, let its users read it, then write the code. An existing package
that fits is used as it is ([framework interfaces](../proto/README.md#framework-interfaces)). A plugin without an
interface of its own gives the reason as `without_proto` in the place of `proto`.

A plugin whose code is the same for every app is declared once, in its own package:

```python
load("//tools/service-kit:plugin.bzl", "service_plugin")

service_plugin(
    name = "backup-copy",
    without_proto = "storage keeps its present interfaces for now; BackupObjects is an entrypoint of plain calls",
    code = "//packages/backup-copy/src:lib",
    fakes = "//tools/storage/testing",
    needs = {
        "plugin": "second_copy",
        "resources": [{"kind": "service", "name": "BACKUP_COPIES", "entrypoint": "BackupObjects"}],
        "dependencies": [{
            "app": "storage",
            "name": "BACKUP_COPIES",
            "attempt_ms": 120000,
            "deadline_ms": 120000,
            "attempts": 1,
        }],
        "platform": ["backup", "second_copy"],
    },
    visibility = ["//visibility:public"],
)
```

One that generates code for each use wraps `service_plugin` in a macro of its own, called in the app's package; `needs`
is then a dict or a generated JSON file. An app may use such a plugin more than once: `ai` is one use for each
[AI feature](../packages/ai-kit/README.md).

| Target | Holds |
| --- | --- |
| `:<name>` | The code the app imports |
| `:<name>_needs` | What it needs of the app |
| `:<name>_check` | Its tests of this use |
| `:<name>_fakes` | Its fakes and ready fault tests |

| `needs` | Meaning |
| --- | --- |
| `plugin` | The id in `[plugins.<id>]`; the only required field |
| `dependencies` | `app`, and `service`, `via` or `name` where they matter. The app's `attempt_ms` and `deadline_ms` may be longer than the plugin's, not shorter; `attempts` is equal |
| `resources` | `{"kind", "name"}`: `database`, `files`, `key_value`, `queue`, `single_instance`, `service` (with `entrypoint`), `span_export`, `var` or `secret`. Kinds are named for their use, not for Cloudflare's product |
| `access` | The kind of `[[access]]` the app must have, such as `owner` |
| `exports` | Classes the release bundle must export |
| `platform` | Platform capabilities the app must have declared, such as `backup` |

The errors it can report have their [cards](service-catalog.md#signals) in `plugin.toml` beside its code: every app that
uses it has them. A plugin that reports nothing says why there (`signals_none`).

The code is plain functions: no registry, no life cycle, no base class. The app passes in bindings and settings; a
plugin reads no `env`, does not import `cloudflare:workers` (the Ops entrypoint, which must extend its class, is the one
exception) and names no Cloudflare type in its interface, only the methods it calls. Storage bindings are used as they
are for now.

| Where it connects | Worker | Go |
| --- | --- | --- |
| Around a request | A function that takes and returns a fetch handler | `func(http.Handler) http.Handler` |
| Around a call | `outbound(…, { send })` | `declared.<Name>.Open(key, wrap)` |
| Work of its own | A function the app calls in its alarm; it answers when it wants to run next | A subcommand's function |
| Its own answers | An exported class, or routes the app adds | Routes on the app's `http.ServeMux` |

Fakes live in `tools/<name>/testing/index.ts` (`storage` for `second_copy`) with `service_fakes()` as the whole build
file; tests import them as `@ziyixi/service-test/<name>`. Workers and Go programs use the same ones.

## When it is done

1. Added to an app and taken out again, `git diff --stat` shows that app's own files only. Two exceptions, both written by
   tools: the app's lines in `pnpm-lock.yaml`, and a catalog generated from every app's declaration.
2. With one thing it needs deleted from app.toml, `bazel build //<app>:release` fails and says what is missing.
3. While what it calls is silent, the app's main work goes on: a fault test shows it.
4. The app's old code for the feature is deleted in the same pull request.

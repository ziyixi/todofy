# What an app's page can do, for programs

The plugin `programs` of the [service kit](../../docs/service-plugins.md). An app says that programs may use its API, and
every method its page calls can then be called by a program the owner gave a key, over HTTPS, through the app
[程序入口](../../api/README.md). No code is written for it: the methods, their checks and their answers are the page's.
Only a method marked `EFFECT_PAGE_ONLY` ([what a method does](../../proto/README.md#what-a-method-does)) stays the page's
alone.

## Open an app

1. `<app>/programs/BUILD.bazel`, with every proto package the page calls:

   ```starlark
   load("//tools/programs:defs.bzl", "programs_api")

   programs_api(protos = ["//proto/watch/ui/v1", "//proto/common/backup/v1"])
   ```

   A page that also asks another app through its own Worker, as Tasks does for the mails, names that app's package with
   the methods the Worker passes on: `only = {"//proto/todofy/mail/v1": ["ListMailItems", …]}`. A method that the app
   refuses whoever calls its entrypoint stands in `leave_out`.

   What deletes, spends, sends or operates is given one method at a time, on a page whose reader does not know the
   method's name: `alone = {"DeleteWatch": "永久删除一个监视，连同它的快照和变化记录"}` says what each of them does, in one line
   of Chinese.

2. In `<app>/app.toml`, which entrypoint answers the calls and with what access:

   ```toml
   [plugins.programs]
   entrypoint = "WatchApi"
   access = "read-write"   # "read" opens only what reads; the entrypoint refuses the rest
   personal = true         # the app holds private content (mail, money, browsing); the owner's page says so beside it
   ```

   and in `<app>/worker/src/BUILD.bazel`, `plugins = ["//<app>/programs"]`.
3. An app without such an entrypoint gets one of [`apiEntrypoint`](../../packages/worker-kit/README.md): Money hands the
   request to its Durable Object ([`money/worker/src/index.ts`](../../money/worker/src/index.ts)), Links to its transcoder
   ([`links-api.ts`](../../links/worker/src/links-api.ts)). It has no address, and the binding is its credential.
   Name its proto service in `INTERFACES` of [`domains.py`](../service-catalog/domains.py).
4. Beside each method that changes something, [what it does](../../proto/README.md#what-a-method-does). The build names the
   ones that do not say.
5. `python3 tools/service-catalog/catalog.py`, which writes the entry's binding into `api/wrangler.toml`, then
   `python3 .github/scripts/drift_desired.py`, which tells Home to expect it.
6. In the app's fault tests, the plugin's ready one: `programsFaults('WatchApi', WatchUiService, { read, change })` of
   `@ziyixi/service-test/programs`, and `programFilesFaults` for an app with files.

It is open once the app and `api` are released, to nobody: the owner gives a program an app, or one method, on the page of
程序入口. To close it again, remove the directory and the app's own lines, and run the two once more.

## What the build refuses

| It refuses | Because |
| --- | --- |
| A method that changes something and has no effect | A key is given by what a method does |
| A method that is given on its own and has no line in `alone` | The owner ticks it by that line |
| A page that imports a service `programs_api` does not name | Whatever a person can do on the page a program can do too |
| A page that asks one of its own addresses that is no method of a proto | The same. An upload or a download is a method too: a service of its own with [`common.file.v1.File`](../../proto/common/file/v1/file.proto) in the file's place, and the function that answers the page's request given to `apiEntrypoint` as `owner` ([Books](../../books/worker/src/index.ts)) |
| A changing method when `access = "read"` | The entrypoint would refuse it after the owner gave it |

## How it runs

`programs_api` compiles the app's protos into an `api.catalog.v1.App` ([proto](../../proto/api/catalog/v1/catalog.proto)):
each method's address, effect, comment and messages. `api` is built with the tables of all apps that have the plugin
(`programs_catalog`), so a change of an app's proto is there with the next release of `api`, which the same merge does.
How a call is checked, counted and repeated: [design](../../api/docs/design.md).

`//tools/programs:check` runs the compiler's tests. What it reads of a method it shares with the
[assistant's tools](../assistant/README.md) (`tools/methods`).

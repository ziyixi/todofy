# An app's tools for the owner's assistant

The plugin `assistant` of the [service kit](../../docs/service-plugins.md). An app says in a table which methods of its
own API the owner's assistant may call. The build checks the table against the app's proto and Personal MCP serves the
result, to whichever assistant is connected ([Changing the assistant](../../personal-mcp/docs/assistant-switch.md)). No
code is written for it, on either side.

## Give an app its tools

1. `<app>/assistant/BUILD.bazel`:

   ```starlark
   load("//tools/assistant:defs.bzl", "assistant_tools")

   assistant_tools(proto = "//proto/watch/ui/v1")
   ```

2. `<app>/assistant/tools.toml`, below.
3. `<app>/assistant/guide.md`, only when using the tools well takes more than their descriptions say: one or more `## `
   sections, in Chinese like the rest of the skill. The build serves them under your app id via `guide(topic)`.
4. In `<app>/app.toml`, which entrypoint the tools call and with what access; the entrypoint checks `props.access`:

   ```toml
   [plugins.assistant]
   entrypoint = "WatchApi"
   access = "read-write"   # "read" when no tool changes anything
   ```

   and in `<app>/worker/src/BUILD.bazel`, `plugins = ["//<app>/assistant"]`, which brings in the table's own check.

5. `python3 tools/service-catalog/catalog.py`, which writes Personal MCP's binding to the app into its `wrangler.toml`,
   then `python3 .github/scripts/drift_desired.py`, which tells Home to expect it.

To take the tools away again, remove the directory and the app's own lines, and run the two once more.

## The table

```toml
service = "watch.ui.v1.WatchUiService"   # whose methods the tools call

[[tools]]
name = "watch_update"                    # unique over all apps, the app's name first
title = "Update watch"
method = "UpdateWatch"
description = "When to use it, and what its answer means."
fields = ["watch.name", "watch.etag", "watch.intent", "request_id"]
required = ["watch.etag", "request_id"]
```

| Key | Meaning |
| --- | --- |
| `fields` | The fields of the request the assistant may give, dotted into a message. Every other field is refused before the app is asked. A message named whole is open with all it has, also what it gets later |
| `required` | Fields it has to give although the proto calls them optional |
| `words` | Shorter words for a field than its comment in the proto, by its dotted name, and `""` where the name says enough: every conversation pays for them. A table `[words]` holds for all tools of the app, a tool's own win over it, and `"watch.*"` means every field below `watch`. A name that no tool has open fails the build |
| `clear_lists` | Request `repeated string` field (not opened in `fields`, on a `body: "*"` method) that `encodeWireRequest` automatically fills with the names of any array fields the assistant explicitly passed as `[]`, so omitted keeps the existing list and `[]` clears it |
| `untrusted = true` | The answer holds text the owner did not write: a page, a mail. Connection instructions treat it as data |
| `own_records = true` | A call reads and writes the owner's own records alone and reaches no page and no other person (`openWorldHint` false), so an assistant need not ask the owner before each write that can be taken back |
| `upfront = true` | The assistant has the tool from the start of a conversation, also where it looks other tools up only when it needs one (`_meta["anthropic/alwaysLoad"]`). Each such tool costs every conversation its text: only for one an assistant would not think to look for |

The proto says the rest, so the table cannot say it differently:

| What | From |
| --- | --- |
| How the call is sent | `google.api.http` |
| Reads, writes or destroys | `GET`, or `idempotency_level = NO_SIDE_EFFECTS`, reads; any other method says it with `(common.effect.v1.effect)` ([proto](../../proto/README.md#what-a-method-does)) |
| May be sent again unchanged | A read, `idempotency_level = IDEMPOTENT`, or a `request_id` in the request |
| The arguments' types and descriptions | The request's fields and their comments, unless `words` says it shorter |
| What an update changes | The fields a call gives: the field mask is filled from them and is not an argument |

## What stays written by hand

A tool that does more than one call of one app is code in `personal-mcp/worker/src`: a watch that is linked to a work
record (`watch.ts`), the day's brief over several apps (`day-brief.ts`), a picture. If a tool only needs the app's answer
cut to size, give the app a method that answers that, and declare it.

## How it runs

`defs.bzl` compiles each table to a `ToolTable` (`proto/assistant/tools/v1`), and joins all apps that have the plugin
into the `Catalog` Personal MCP is built with. It versions only the core skill. The separate `assistant-guides.json`
maps the shared topics from [guides.md](../../personal-mcp/plugin/guides.md) and each app id to their text. Duplicate
topics fail the build. A changed guide is available on release and does not invalidate a saved core skill. `declared-tools.ts` serves the
catalog, and names the assistant that calls to the app in the header `x-assistant`, for an app that keeps who wrote
what. An app that does not answer fails its own tools with `<APP>_UNAVAILABLE` and no other.

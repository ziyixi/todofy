# Apps declare the assistant's tools, and Watch is built with the service kit

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The plugin `assistant` ([tools/assistant](../../../tools/assistant/README.md)): an app lists in `assistant/tools.toml`
  which methods of its API the owner's assistant may call, and in `assistant/guide.md` how to use them well. The build
  takes the arguments, the effect and the call from the app's proto, refuses a table that disagrees with it, and gives
  Personal MCP one catalog of all apps (`proto/assistant/tools/v1`). `personal-mcp/worker/src/declared-tools.ts` serves
  it; the skill an assistant keeps gets every app's guide and a version written by the build.
- Personal MCP's bindings for these tools (`ASSISTANT_<APP>`) are written by `tools/service-catalog/catalog.py`, so an
  app that takes the plugin, or gives it up, changes its own files only.
- Watch is the first user: `watch_list`, `watch_get`, `watch_preview` and `watch_update` come from its table and their
  handwritten code is gone. The tools that also touch a work record stay in Personal MCP.
- Watch's build files are the service kit's macros. Its fault tests run the production bundle while a site, the
  evidence or the backup bucket, Tasks, Storage or Home never answers. They found that a silent Tasks or bucket held the
  object's alarm, and with it every check, until the platform ended it. Tasks is now waited for 10 seconds and a bucket
  30, which `limited` in `@ziyixi/worker-kit/dependency` gives to every call of a bucket.

## Checks after the merge

- Personal MCP and Watch run the merged commit or a newer one; Home shows no drift for either.
- From a connected assistant, `watch_list` and `watch_get` answer as before, and `assistant_check` names the new skill
  version.

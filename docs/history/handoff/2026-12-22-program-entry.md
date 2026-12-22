# Whatever a page can do, a program can do

Branch: claude/project-thread-sq969o
Status: merged
Updated: 2026-12-22

## Done

- `common.effect.v1.effect`: what a method does, beside it in the proto; Watch, Links and the backup's service say it.
- The plugin `programs` (`tools/programs`): an app opens the methods its page calls with one build file and three lines in
  `app.toml`. The build refuses a page that calls anything a program cannot.
- The app `api` (程序入口): a page where the owner gives a program a key and what it may do, and the addresses programs
  call. Rate limits, repeatable changes, a record of calls without content, backup, second copy, drill, status for Home.
- Watch and Links are open to it. No key exists yet.

## Verified on this machine

- Unit, runtime and fault tests of `api`, `links` and `watch`, the page at two widths, the plugin's compiler.

## Not here yet

- Uploads and downloads that are no methods, so Books, Piano and Mail Hero cannot join yet.
- The same calls as tools for coding agents (MCP), and the other applications.

## After merging

[api-first-release.md](../../../handoff/api-first-release.md).
